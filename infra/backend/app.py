

import hmac
import json
import logging
import os
import re
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Key
from botocore.config import Config
from botocore.exceptions import ClientError

LOG = logging.getLogger()
LOG.setLevel(logging.INFO)

REGION = os.environ.get("AWS_REGION", "ap-south-1")
TABLE = boto3.resource("dynamodb").Table(os.environ["REPORTS_TABLE"])
PHOTO_BUCKET = os.environ["PHOTO_BUCKET"]
USER_POOL_ID = os.environ["USER_POOL_ID"]
# Secret code that turns a newly signed-up account into an admin. Empty = admin sign-up is disabled.
ADMIN_SIGNUP_CODE = os.environ.get("ADMIN_SIGNUP_CODE", "")
S3 = boto3.client("s3", region_name=REGION, endpoint_url=f"https://s3.{REGION}.amazonaws.com",
                  config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}))
REKOGNITION = boto3.client("rekognition", region_name=REGION)
COGNITO = boto3.client("cognito-idp", region_name=REGION)

SETTINGS_ID = "#settings"                 # one row in the table stores the ON/OFF switch
MAX_PHOTO_BYTES = 5 * 1024 * 1024
PHOTO_TYPES = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
STATUSES = ["Submitted", "In Progress", "Resolved", "Rejected"]

# category -> (department, words that point to it in Rekognition labels, base priority 1-3)
CATEGORIES = {
    "Pothole / Road Damage": ("Roads & Public Works",
                              ["pothole", "pot hole", "road", "asphalt", "tarmac", "crack", "gravel", "rubble"], 2),
    "Garbage / Waste": ("Sanitation",
                        ["garbage", "trash", "litter", "waste", "rubbish", "plastic", "bottle", "landfill", "dump"], 2),
    "Water Leak / Flooding": ("Water & Drainage",
                              ["flood", "puddle", "sewer", "drain", "leak", "pipe", "manhole", "mud", "water"], 3),
    "Streetlight / Electrical": ("Electrical",
                                 ["street light", "lamp", "utility pole", "power lines", "wire", "cable", "electrical"], 2),
    "Fallen Tree / Vegetation": ("Parks & Horticulture",
                                 ["tree", "branch", "log", "vegetation", "bush", "plant"], 2),
    "Graffiti / Vandalism": ("Public Property",
                             ["graffiti", "vandal", "mural", "broken glass"], 1),
    "Stray Animals": ("Animal Control",
                      ["dog", "cow", "cattle", "canine", "monkey", "pig", "animal"], 2),
    "Other": ("General Administration", [], 1),
}
URGENT_WORDS = re.compile(r"danger|accident|injur|electrocut|fire|spark|urgent|school|hospital|child|collapse",
                          re.IGNORECASE)
PRIORITY_NAMES = {1: "Low", 2: "Medium", 3: "High"}

_site_cache = {"on": True, "at": 0.0}


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def _json_default(value):
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    raise TypeError(type(value).__name__)


def reply(status, body):
    return {"statusCode": status, "headers": {"Content-Type": "application/json", "Cache-Control": "no-store"},
            "body": json.dumps(body, default=_json_default)}


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def read_body(event):
    raw = event.get("body") or "{}"
    if event.get("isBase64Encoded"):
        import base64
        raw = base64.b64decode(raw).decode("utf-8")
    if len(raw) > 20_000:
        raise ApiError(413, "Request is too large.")
    try:
        body = json.loads(raw)
    except ValueError:
        raise ApiError(400, "Invalid JSON.") from None
    if not isinstance(body, dict):
        raise ApiError(400, "Invalid JSON.")
    return body


def text(body, name, low, high, label=None):
    value = body.get(name, "")
    if not isinstance(value, str) or not low <= len(value.strip()) <= high:
        raise ApiError(400, f"{label or name.capitalize()} must be {low}-{high} characters.")
    return value.strip()


# ---------------------------------------------------------------- site ON/OFF switch
def site_is_on():
    if time.time() - _site_cache["at"] > 5:
        item = TABLE.get_item(Key={"reportId": SETTINGS_ID}).get("Item") or {}
        _site_cache.update(on=item.get("siteOn", True) is not False, at=time.time())
    return _site_cache["on"]


def set_site(body, user):
    if not isinstance(body.get("on"), bool):
        raise ApiError(400, "Send {\"on\": true} or {\"on\": false}.")
    TABLE.put_item(Item={"reportId": SETTINGS_ID, "siteOn": body["on"],
                         "changedBy": user["email"], "changedAt": now_iso()})
    _site_cache.update(on=body["on"], at=time.time())
    return {"on": body["on"]}


# ---------------------------------------------------------------- users
def current_user(event):
    claims = (event.get("requestContext", {}).get("authorizer", {}).get("jwt", {}) or {}).get("claims") or {}
    if claims.get("token_use") != "id" or not claims.get("sub"):
        raise ApiError(401, "Please sign in.")
    return {"id": claims["sub"], "username": claims.get("cognito:username", claims["sub"]),
            "email": claims.get("email", ""), "name": claims.get("name", "")}


def is_admin(user):
    # Ask Cognito each time, so removing someone from the group takes effect immediately.
    pages = COGNITO.get_paginator("admin_list_groups_for_user").paginate(
        UserPoolId=USER_POOL_ID, Username=user["username"])
    return any(g["GroupName"] == "admins" for page in pages for g in page["Groups"])


def claim_admin(body, user):
    """Admin sign-up: a correct access code adds this account to the admins group."""
    code = body.get("code")
    if len(ADMIN_SIGNUP_CODE) < 8:
        raise ApiError(403, "Admin sign-up is not enabled. Ask the project owner to add you as admin.")
    if not isinstance(code, str) or not hmac.compare_digest(code.strip().encode(), ADMIN_SIGNUP_CODE.encode()):
        LOG.warning("Wrong admin access code for %s", user["email"])
        raise ApiError(403, "Wrong admin access code. Your account was created as a citizen account.")
    COGNITO.admin_add_user_to_group(UserPoolId=USER_POOL_ID, Username=user["username"], GroupName="admins")
    LOG.info("Admin access granted to %s", user["email"])
    return {"admin": True}


def require_admin(user):
    if not is_admin(user):
        raise ApiError(403, "Only administrators can do this.")


# ---------------------------------------------------------------- photos and AI
def photo_url(key):
    return S3.generate_presigned_url("get_object", Params={"Bucket": PHOTO_BUCKET, "Key": key}, ExpiresIn=3600)


def create_upload(body, user):
    content_type = body.get("contentType")
    if content_type not in PHOTO_TYPES:
        raise ApiError(400, "Upload a JPG, PNG or WEBP photo.")
    key = f"uploads/{user['id']}/{uuid.uuid4()}.{PHOTO_TYPES[content_type]}"
    form = S3.generate_presigned_post(
        PHOTO_BUCKET, key, Fields={"Content-Type": content_type},
        Conditions=[{"Content-Type": content_type}, ["content-length-range", 1, MAX_PHOTO_BYTES]],
        ExpiresIn=300)
    return {"photoKey": key, "url": form["url"], "fields": form["fields"]}


def own_photo(body, user):
    key = body.get("photoKey")
    if not isinstance(key, str) or not key.startswith(f"uploads/{user['id']}/") or ".." in key:
        raise ApiError(400, "Upload a photo first.")
    try:
        S3.head_object(Bucket=PHOTO_BUCKET, Key=key)
    except ClientError:
        raise ApiError(400, "The photo upload did not finish. Please upload it again.") from None
    return key


def classify(key):
    """Ask Rekognition what is in the photo and turn its labels into a civic category."""
    try:
        found = REKOGNITION.detect_labels(Image={"S3Object": {"Bucket": PHOTO_BUCKET, "Name": key}},
                                          MaxLabels=25, MinConfidence=60)["Labels"]
    except ClientError as error:
        LOG.warning("Rekognition unavailable: %s", error.response["Error"]["Code"])
        return {"available": False, "labels": [], "category": "Other", "confidence": 0}
    labels = [{"name": l["Name"], "confidence": round(l["Confidence"])} for l in found]
    scores = {}
    for label in labels:
        name = label["name"].lower()
        for category, (_, words, _) in CATEGORIES.items():
            if any(word in name for word in words):
                scores[category] = scores.get(category, 0) + label["confidence"]
    if not scores:
        return {"available": True, "labels": labels[:8], "category": "Other", "confidence": 0}
    best = max(scores, key=scores.get)
    confidence = min(99, max(l["confidence"] for l in labels
                             if any(w in l["name"].lower() for w in CATEGORIES[best][1])))
    return {"available": True, "labels": labels[:8], "category": best, "confidence": confidence}


def analyze(body, user):
    result = classify(own_photo(body, user))
    result["department"] = CATEGORIES[result["category"]][0]
    return result


def priority_for(category, description):
    score = CATEGORIES[category][2] + (1 if URGENT_WORDS.search(description) else 0)
    return PRIORITY_NAMES[min(3, score)]


# ---------------------------------------------------------------- reports
def public(item):
    report = {k: v for k, v in item.items() if k != "photoKey"}
    if item.get("photoKey"):
        report["photoUrl"] = photo_url(item["photoKey"])
    return report


def create_report(body, user):
    key = own_photo(body, user)
    description = text(body, "description", 10, 1000)
    location = text(body, "location", 3, 200)
    ai = classify(key)
    category = body.get("category") or ai["category"]
    if category not in CATEGORIES:
        raise ApiError(400, "Choose a valid category.")
    coords = {}
    for name in ("lat", "lng"):
        value = body.get(name)
        if value not in (None, ""):
            try:
                number = float(value)
            except (TypeError, ValueError):
                raise ApiError(400, "Invalid map position.") from None
            if not (-90 <= number <= 90 if name == "lat" else -180 <= number <= 180):
                raise ApiError(400, "Invalid map position.")
            coords[name] = f"{number:.6f}"
    stamp = now_iso()
    item = {
        "reportId": str(uuid.uuid4()), "ownerId": user["id"], "ownerEmail": user["email"],
        "ownerName": user["name"], "photoKey": key, "description": description, "location": location,
        "category": category, "department": CATEGORIES[category][0],
        "priority": priority_for(category, description), "status": "Submitted",
        "ai": {"available": ai["available"], "category": ai["category"], "confidence": ai["confidence"],
               "labels": ai["labels"], "acceptedByCitizen": category == ai["category"]},
        "history": [{"status": "Submitted", "at": stamp, "by": "citizen", "note": "Report created"}],
        "createdAt": stamp, "updatedAt": stamp, **coords,
    }
    TABLE.put_item(Item=item, ConditionExpression="attribute_not_exists(reportId)")
    return public(item)


def my_reports(user):
    items, kwargs = [], {"IndexName": "OwnerIndex", "KeyConditionExpression": Key("ownerId").eq(user["id"]),
                         "ScanIndexForward": False}
    while True:
        page = TABLE.query(**kwargs)
        items += page["Items"]
        if "LastEvaluatedKey" not in page or len(items) >= 500:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    return {"reports": [public(i) for i in items]}


def all_reports():
    items, kwargs = [], {}
    while True:
        page = TABLE.scan(**kwargs)
        items += [i for i in page["Items"] if i["reportId"] != SETTINGS_ID]
        if "LastEvaluatedKey" not in page or len(items) >= 2000:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    items.sort(key=lambda i: i.get("createdAt", ""), reverse=True)
    return {"reports": [public(i) for i in items]}


def update_report(report_id, body, user):
    if not report_id or report_id == SETTINGS_ID:
        raise ApiError(404, "Report not found.")
    status = body.get("status")
    if status not in STATUSES:
        raise ApiError(400, "Choose a valid status.")
    note = body.get("note") or ""
    if not isinstance(note, str) or len(note) > 500:
        raise ApiError(400, "Note must be at most 500 characters.")
    stamp = now_iso()
    names, values = {"#s": "status"}, {":s": status, ":t": stamp,
                                       ":h": [{"status": status, "at": stamp, "by": user["email"], "note": note.strip()}]}
    expression = "SET #s = :s, updatedAt = :t, history = list_append(history, :h)"
    department = body.get("department")
    if department:
        if department not in {d for d, _, _ in CATEGORIES.values()}:
            raise ApiError(400, "Choose a valid department.")
        values[":d"] = department
        expression += ", department = :d"
    try:
        item = TABLE.update_item(Key={"reportId": report_id}, UpdateExpression=expression,
                                 ConditionExpression="attribute_exists(reportId)",
                                 ExpressionAttributeNames=names, ExpressionAttributeValues=values,
                                 ReturnValues="ALL_NEW")["Attributes"]
    except ClientError as error:
        if error.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise ApiError(404, "Report not found.") from None
        raise
    return public(item)


# ---------------------------------------------------------------- router
def handler(event, context):
    route = event.get("routeKey", "")
    try:
        if route == "GET /site":
            return reply(200, {"on": site_is_on()})
        user = current_user(event)
        if route == "POST /admin/claim":
            return reply(200, claim_admin(read_body(event), user))
        if route == "PUT /site":
            require_admin(user)
            return reply(200, set_site(read_body(event), user))
        if not site_is_on():
            return reply(503, {"error": "CivicAI is switched OFF by the administrator. Please try again later.",
                               "siteOff": True})
        if route == "POST /uploads":
            return reply(200, create_upload(read_body(event), user))
        if route == "POST /analyze":
            return reply(200, analyze(read_body(event), user))
        if route == "POST /reports":
            return reply(201, create_report(read_body(event), user))
        if route == "GET /reports":
            return reply(200, my_reports(user))
        if route == "GET /admin/reports":
            require_admin(user)
            return reply(200, all_reports())
        if route == "PATCH /admin/reports/{id}":
            require_admin(user)
            report_id = (event.get("pathParameters") or {}).get("id", "")
            return reply(200, update_report(report_id, read_body(event), user))
        raise ApiError(404, "Not found.")
    except ApiError as error:
        return reply(error.status, {"error": error.message})
    except ClientError as error:
        LOG.error("AWS error on %s: %s", route, error.response["Error"]["Code"])
        return reply(503, {"error": "The service is temporarily unavailable. Please try again."})
