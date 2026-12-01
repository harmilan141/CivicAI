# CivicAI: Build it on AWS yourself, step by step

This guide sets up the whole project **by hand in the AWS console**. For every step it says
**what** you are creating and **why** the project needs it, so you understand each piece.

> Region: use **Asia Pacific (Mumbai) `ap-south-1`** for everything (top-right corner of the
> console). All services must be in the **same region**, or they cannot talk to each other.

Time needed: about 60–90 minutes the first time.

---

## The big picture (read this first)

```
 Citizen / Admin browser
        │  opens https://xxxx.cloudfront.net
        ▼
 ┌─────────────┐   files    ┌──────────────────┐
 │ CloudFront  │◀──────────│ S3 website bucket │   (HTML, CSS, JS)
 └─────────────┘            └──────────────────┘
        │
        │ 1. sign up / sign in  ───────────────▶  Amazon Cognito (users, passwords, email codes)
        │                                            │ gives the browser a signed "ID token"
        │ 2. API calls + ID token
        ▼
 ┌──────────────────┐  token checked  ┌──────────────────┐
 │ API Gateway      │───────────────▶│ AWS Lambda       │  (our Python code: app.py)
 │ (HTTP API)       │                 └──────────────────┘
 └──────────────────┘                   │       │        │
        3. photo goes straight to S3    │       │        │
           using a one-time upload form ▼       ▼        ▼
                              S3 photo bucket  Rekognition  DynamoDB
                              (private)        (AI: what's   (reports table)
                                               in the photo?)
```

**Why no EC2?** EC2 is a virtual computer you rent by the hour. It costs money even when
nobody uses the site, and you must patch and secure it yourself. CivicAI is **serverless**:
Lambda runs our code only when a request arrives, and the rest are managed services. So it
costs almost nothing when idle, scales automatically and needs no server maintenance.

---

## Step 0 – AWS account and a safe login

### 0.1 Create the AWS account
1. Go to <https://aws.amazon.com> → **Create an AWS Account**.
2. Enter your email and an account name (e.g. `civicai-project`), verify the email code,
   choose a strong password.
3. Choose **Personal** account, fill in your details, add a debit/credit card (AWS charges
   ₹2 or so to verify it and refunds it), verify your phone.
4. Choose the **Free** plan if offered (you get free credits and cannot be charged until
   you upgrade). Otherwise choose **Basic support – Free**.

The email + password you just made is the **root user**. Root can do *everything*,
including closing the account, so we protect it and avoid using it daily.

### 0.2 Protect the root user with MFA
Console → top-right account name → **Security credentials** → **Assign MFA device** →
**Authenticator app** → scan the QR code with Google Authenticator / Microsoft Authenticator
→ type two codes. Now signing in needs your password **and** a code from your phone.

### 0.3 Create your own admin login (IAM user)
**IAM (Identity and Access Management)** controls *who* can do *what* in your AWS account.

1. Search **IAM** → **Users** → **Create user**.
2. User name: `harmilan-admin`. Tick **Provide user access to the AWS Management Console**
   → **I want to create an IAM user** → set a custom password → untick "must create a new password".
3. Permissions: **Attach policies directly** → tick **AdministratorAccess** → **Create user**.
4. Copy the **Console sign-in URL** shown (looks like
   `https://123456789012.signin.aws.amazon.com/console`).
5. Sign out of root and sign in with that URL, user name `harmilan-admin` and your password.
   Add MFA for this user too (IAM → Users → harmilan-admin → Security credentials → Assign MFA).

**From now on, always use this IAM login.** Your *account ID* (12 digits) + *IAM user name*
+ password is your "advanced" login. The root email login is only for billing and emergencies.

### 0.4 Budget alert (so you are never surprised by a bill)
Search **Billing and Cost Management** → **Budgets** → **Create budget** → **Use a template**
→ **Zero spend budget** → enter your email → **Create budget**.
AWS now emails you the moment anything costs even $0.01.

---

## Step 1 – DynamoDB: the reports database

**What:** DynamoDB is a fully managed NoSQL database. No server to run; you pay per read/write.
**Why:** every report (description, location, category, status history…) is stored here.

1. Search **DynamoDB** → **Tables** → **Create table**.
2. Table name: `civicai-reports`
3. Partition key: `reportId` (String). Leave sort key empty.
4. Table settings: **Customize settings** → Capacity mode **On-demand** → **Create table**.
5. Wait until it says **Active**, open it → **Indexes** tab → **Create index**:
   - Partition key `ownerId` (String), Sort key `createdAt` (String)
   - Index name: `OwnerIndex` → **Create index**.

**Why the index?** The table is organised by `reportId`. To quickly show a citizen "my
reports", we need to look up by `ownerId`. The index is a second, automatically maintained
copy sorted by owner and date, so we don't scan the whole table.

---

## Step 2 – Cognito: sign up, sign in and email codes

**What:** Amazon Cognito is a ready-made user directory. It stores users and (hashed)
passwords, sends email verification and password-reset codes, and gives a signed
**ID token (JWT)** after sign-in.
**Why:** we never store passwords ourselves, which is safer and less work.

1. Search **Cognito** → **Create user pool**.
2. Application type: **Single-page application (SPA)**. Name your application: `civicai-web`.
3. Options for sign-in identifiers: tick **Email**.
4. Self-registration: **Enable** (citizens create their own accounts).
5. Required attributes for sign-up: `email` (add `name` if the list allows it).
6. **Create user directory**.
7. Open the new user pool and copy these two values into a notepad:
   - **User pool ID** (Overview page), like `ap-south-1_AbCdEf123`
   - **Client ID**: left menu **App clients** → `civicai-web` → Client ID
8. Allow password sign-in: **App clients** → `civicai-web` → **Edit** (App client information)
   → Authentication flows: make sure **ALLOW_USER_PASSWORD_AUTH** and
   **ALLOW_REFRESH_TOKEN_AUTH** are ticked → **Save changes**.
9. Create the admin group: left menu **Groups** → **Create group** → name `admins` → **Create**.

Password rule (Cognito default): at least 8 characters with uppercase, lowercase, a number
and a symbol, for example `Civic@2026`.

> Email codes come from `no-reply@verificationemail.com` (about 50 emails/day free).
> Tell testers to check spam. For more volume you would connect Amazon SES.

---

## Step 3 – S3: two private buckets

**What:** Amazon S3 stores files ("objects") in "buckets". Bucket names are global, so
add your name to make them unique.
**Why:** one bucket holds the **website files**, the other holds **uploaded photos**.
Both stay **private** (Block all public access = ON). Nobody can read them directly.

1. Search **S3** → **Create bucket**
   - Name: `civicai-site-harmilan` (lowercase, no spaces) → keep **Block all public access** ticked → **Create bucket**.
2. **Create bucket** again
   - Name: `civicai-photos-harmilan` → keep **Block all public access** ticked → **Create bucket**.

We'll add the CORS rule to the photo bucket in Step 5.

---

## Step 4 – CloudFront: the HTTPS website address

**What:** CloudFront is AWS's content delivery network (CDN). It serves our site over
**HTTPS** from servers close to the user and is the only thing allowed to read the
website bucket.
**Why HTTPS matters:** passwords travel encrypted, and browsers only allow "use my
location" (GPS) on HTTPS pages.

1. Search **CloudFront** → **Create distribution** (if asked to choose a plan, pick **Free**/pay-as-you-go).
2. Origin: choose **Amazon S3** → select `civicai-site-harmilan`.
3. Origin access: choose **Origin access control settings (recommended)** → create/accept a new OAC.
   (OAC = CloudFront signs its requests, so the bucket can stay private.)
4. Web Application Firewall: **Do not enable security protections** (not needed for a project; avoids cost).
5. Default root object: `index.html`.
6. **Create distribution**.
7. If a banner says **Copy policy**, click it, open the bucket `civicai-site-harmilan` →
   **Permissions** → **Bucket policy** → **Edit** → paste → **Save**. (If the console
   applied it automatically, skip this.)
8. Copy the **Distribution domain name**, like `d1abcd2efgh3.cloudfront.net`.
   Your website URL is `https://d1abcd2efgh3.cloudfront.net`. (Deploying takes ~5 minutes.)

---

## Step 5 – Allow the website to upload photos (S3 CORS)

**What:** CORS (Cross-Origin Resource Sharing) is a browser safety rule: a page from one
website may only send data to another site if that site says "I allow you".
**Why:** the browser uploads photos *directly* to the photo bucket (not through Lambda),
so the bucket must allow our CloudFront address.

S3 → `civicai-photos-harmilan` → **Permissions** → **Cross-origin resource sharing (CORS)** → **Edit**, paste (use *your* CloudFront URL):

```json
[
  {
    "AllowedOrigins": ["https://d1abcd2efgh3.cloudfront.net"],
    "AllowedMethods": ["POST", "GET"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3000
  }
]
```

---

## Step 6 – IAM role: what our Lambda code is allowed to do

**What:** a **role** is a set of permissions that an AWS service (here, Lambda) can use.
**Why:** by default Lambda can do nothing. We give it **only** the exact permissions it
needs. This is called **least privilege**, a key security idea.

1. **IAM** → **Roles** → **Create role** → Trusted entity **AWS service** → Use case **Lambda** → **Next**.
2. Search and tick **AWSLambdaBasicExecutionRole** (lets Lambda write logs to CloudWatch) → **Next**.
3. Role name `civicai-lambda-role` → **Create role**.
4. Open the role → **Add permissions** → **Create inline policy** → **JSON** tab → paste the
   policy below. Replace `ACCOUNT_ID` (your 12-digit account ID, top-right menu),
   `USER_POOL_ID`, and the bucket name if yours differs.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReportsTable",
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Scan", "dynamodb:Query"],
      "Resource": [
        "arn:aws:dynamodb:ap-south-1:ACCOUNT_ID:table/civicai-reports",
        "arn:aws:dynamodb:ap-south-1:ACCOUNT_ID:table/civicai-reports/index/OwnerIndex"
      ]
    },
    {
      "Sid": "Photos",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::civicai-photos-harmilan/uploads/*"
    },
    {
      "Sid": "AIImageLabels",
      "Effect": "Allow",
      "Action": "rekognition:DetectLabels",
      "Resource": "*"
    },
    {
      "Sid": "CheckAdminGroup",
      "Effect": "Allow",
      "Action": "cognito-idp:AdminListGroupsForUser",
      "Resource": "arn:aws:cognito-idp:ap-south-1:ACCOUNT_ID:userpool/USER_POOL_ID"
    }
  ]
}
```
5. **Next** → policy name `civicai-permissions` → **Create policy**.

---

## Step 7 – Lambda: our backend code

**What:** AWS Lambda runs code **without a server**. You upload a function; AWS runs it
each time a request comes in and charges per request (1 million requests/month free).
**Why:** this is the "brain": it validates input, creates upload links, calls the AI,
saves reports and checks admin rights.

1. Search **Lambda** → **Create function** → **Author from scratch**.
2. Name `civicai-api`, Runtime **Python 3.12**, Architecture x86_64.
3. Permissions → **Change default execution role** → **Use an existing role** → `civicai-lambda-role`.
4. **Create function**.
5. **Code** tab: open `lambda_function.py`, delete everything, paste the full contents of
   [`infra/backend/app.py`](../infra/backend/app.py) → click **Deploy**.
6. Scroll to **Runtime settings** → **Edit** → Handler: `lambda_function.handler` → **Save**.
   (Handler = "file name . function name" that AWS should call.)
7. **Configuration** → **General configuration** → **Edit** → Memory `256` MB, Timeout `20` sec → **Save**.
8. **Configuration** → **Environment variables** → **Edit** → add:

| Key | Value |
|---|---|
| `REPORTS_TABLE` | `civicai-reports` |
| `PHOTO_BUCKET` | `civicai-photos-harmilan` |
| `USER_POOL_ID` | your User pool ID, e.g. `ap-south-1_AbCdEf123` |

→ **Save**. (Environment variables keep settings out of the code.)

---

## Step 8 – API Gateway: the front door to Lambda

**What:** API Gateway gives our Lambda a public HTTPS address and routes each URL
(e.g. `POST /reports`) to it. It also **checks the Cognito token** before Lambda even runs,
and limits how many requests per second are allowed (throttling).
**Why:** browsers can't call Lambda directly; API Gateway is the secure, managed entry point.

### 8.1 Create the API
1. Search **API Gateway** → **Create API** → **HTTP API** → **Build**.
2. **Add integration** → **Lambda** → choose `civicai-api`. API name: `civicai-api` → **Next**.
3. Configure routes: add these 8 routes, all with target `civicai-api`:

| Method | Path | Who can call it |
|---|---|---|
| GET | `/site` | anyone (shows if site is ON/OFF) |
| PUT | `/site` | admin (switch ON/OFF) |
| POST | `/uploads` | signed-in user |
| POST | `/analyze` | signed-in user |
| POST | `/reports` | signed-in user |
| GET | `/reports` | signed-in user |
| GET | `/admin/reports` | admin |
| PATCH | `/admin/reports/{id}` | admin |

4. **Next** → Stage `$default` with **Auto-deploy** ON → **Next** → **Create**.
5. Copy the **Invoke URL**, like `https://abc123xyz.execute-api.ap-south-1.amazonaws.com`.

### 8.2 Require sign-in (JWT authorizer)
1. Left menu **Authorization** → **Manage authorizers** → **Create** → type **JWT**.
2. Name `cognito-jwt`, Identity source `$request.header.Authorization`
3. Issuer URL: `https://cognito-idp.ap-south-1.amazonaws.com/USER_POOL_ID`
4. Audience: your **Client ID** → **Create**.
5. **Attach authorizers to routes** tab: attach `cognito-jwt` to **every route except `GET /site`**.

Now API Gateway rejects any request without a valid, unexpired token from *our* user pool.
Admin-only routes are checked again inside Lambda (is the user in the `admins` group?).

### 8.3 CORS
Left menu **CORS** → **Configure**:
- Access-Control-Allow-Origin: `https://d1abcd2efgh3.cloudfront.net` (your CloudFront URL) → **Add**
- Access-Control-Allow-Headers: `authorization`, `content-type`
- Access-Control-Allow-Methods: `GET`, `POST`, `PUT`, `PATCH`, `OPTIONS`
- Max age: `600` → **Save**

### 8.4 (Recommended) Throttling
Left menu **Throttling** → stage `$default` → **Edit** → Burst `20`, Rate `10` → **Save**.
This stops anyone flooding the API (and your bill).

---

## Step 9 – Connect the website and upload it

1. Open `frontend/config.js` on your computer and fill in your values:

```js
window.CIVICAI_CONFIG = {
  apiUrl: "https://abc123xyz.execute-api.ap-south-1.amazonaws.com",
  region: "ap-south-1",
  userPoolId: "ap-south-1_AbCdEf123",
  clientId: "your-client-id"
};
```
(These are **public** identifiers, not secrets. Security comes from Cognito tokens and IAM.)

2. S3 → `civicai-site-harmilan` → **Upload** → **Add files** → select all 6 files from the
   `frontend` folder (`index.html`, `citizen.html`, `admin.html`, `app.js`, `style.css`,
   `config.js`) → **Upload**.
3. Open `https://d1abcd2efgh3.cloudfront.net`. The sign-in page should appear.

---

## Step 10 – Make yourself admin

1. On the website: **Create an account** with your email → enter the 6-digit code from your email → sign in once.
2. AWS console → **Cognito** → your user pool → **Users** → click your email →
   **Add user to group** → `admins` → **Add**.
3. On the website: **Sign out**, then sign in again (the new token now contains the
   `admins` group). You land on the **Admin dashboard**.

---

## Step 11 – Test everything

- [ ] Sign up a second (citizen) account in a private/incognito window, verify the email code.
- [ ] Choose a photo of a pothole or garbage → see the **AI suggestion** and labels.
- [ ] Tap **Use my current location**, fill the description, **Submit**. It appears in "My reports".
- [ ] As admin: see the report, stats and chart; change status to **In Progress** with a note; save.
- [ ] As the citizen: refresh. The status timeline shows the update.
- [ ] Admin **Export CSV** downloads a spreadsheet.
- [ ] Admin **Turn OFF** → the citizen can no longer use the site → **Turn ON** again.
- [ ] **Forgot password?** sends a reset code and the new password works.

If something fails: **Lambda** → `civicai-api` → **Monitor** → **View CloudWatch logs**
shows the error. Browser **F12 → Console** shows front-end errors.

---

## Saving money and cleaning up

| Service | Free usage | Charged when |
|---|---|---|
| Lambda | 1M requests/month always free | only when code runs |
| API Gateway (HTTP) | 1M calls/month (first 12 months) | per request |
| DynamoDB | 25 GB storage always free | per read/write beyond free |
| S3 | 5 GB (first 12 months) | storage + requests |
| CloudFront | 1 TB data + 10M requests/month always free | beyond that |
| Cognito (Lite) | 10,000 monthly active users free | beyond that |
| Rekognition | 1,000 images/month (first 12 months) | ≈ $0.001 per photo |

- **Pause:** admin dashboard → **Turn OFF**.
- **Delete everything (after your viva):** delete the CloudFront distribution (Disable first,
  wait, then Delete), API Gateway API, Lambda function, DynamoDB table, Cognito user pool,
  IAM role, and empty + delete both S3 buckets.

---

## Optional shortcut: Infrastructure as Code

Everything above is also written as a **CloudFormation template** in
[`infra/template.yaml`](../infra/template.yaml). In **AWS CloudShell** you can create the
whole setup with one command:

```bash
git clone https://github.com/harmilan141/CivicAI.git && cd CivicAI && bash scripts/deploy.sh
```
and remove it all with `bash scripts/destroy.sh`. Doing it by hand first (this guide) is the
best way to understand it; the template shows how real teams automate the same setup.
