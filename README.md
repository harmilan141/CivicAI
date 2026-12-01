# CivicAI: AI-assisted civic issue reporting on AWS

CivicAI lets citizens report problems in their city with a photo: potholes, garbage,
water leaks, broken streetlights, fallen trees, stray animals and more.
**Amazon Rekognition** suggests the category from the photo, the report is routed to the
right municipal department with a priority, and citizens can track it until it is resolved.

## Features

**Citizens**
- Sign up with email, verify with a 6-digit code, reset forgotten passwords
- Upload a photo (JPG/PNG/WEBP, up to 5 MB) and get an instant AI category suggestion
- Add a description, landmark and optional GPS location
- Track every report with a status timeline and admin notes

**Administrators**
- Dashboard with totals, open high-priority count and AI acceptance rate
- Reports-by-category chart, search and filters (status, category, priority)
- Update status (Submitted → In Progress → Resolved / Rejected), reassign department, add notes
- Export reports to CSV
- **Website ON/OFF switch** to pause the whole service

## Architecture (fully serverless)

```
Browser ──HTTPS──▶ CloudFront ──▶ S3 (website files, private)
   │
   ├── Amazon Cognito (sign-up, sign-in, email codes, JWT tokens, "admins" group)
   │
   └──HTTPS + JWT──▶ API Gateway (HTTP API) ──▶ AWS Lambda (Python)
                                                   ├── DynamoDB (reports)
                                                   ├── S3 (photos, private, pre-signed URLs)
                                                   └── Rekognition (image labels → category)
```

| Layer | AWS service |
|---|---|
| Website hosting | Amazon S3 + Amazon CloudFront |
| Authentication | Amazon Cognito |
| API | Amazon API Gateway (HTTP API, JWT authorizer) |
| Business logic | AWS Lambda (Python 3.12) |
| Database | Amazon DynamoDB |
| Photo storage | Amazon S3 |
| AI | Amazon Rekognition |
| Logs | Amazon CloudWatch |
| Infrastructure as Code | AWS CloudFormation (optional) |

## Project structure

```
frontend/          index.html (sign-in), citizen.html, admin.html, app.js, style.css, config.js
infra/backend/     app.py: the Lambda function (all API routes)
infra/template.yaml  CloudFormation template for the whole stack
scripts/           deploy.sh / destroy.sh: optional one-command setup and removal
docs/              AWS-SETUP-GUIDE.md (manual console setup), VIVA-NOTES.md
```

## Setup

- **Step by step in the AWS console:** [docs/AWS-SETUP-GUIDE.md](docs/AWS-SETUP-GUIDE.md)
- **Automatic (AWS CloudShell):**
  ```bash
  git clone https://github.com/harmilan141/CivicAI.git && cd CivicAI && bash scripts/deploy.sh
  ```
  Remove everything later with `bash scripts/destroy.sh`.

### Updating a setup you built by hand

After changing code on GitHub, open **AWS CloudShell** in the region you used (e.g. Sydney `ap-southeast-2`) and run:

```bash
git clone https://github.com/harmilan141/CivicAI.git   # first time only
cd CivicAI && git pull && bash scripts/update-aws.sh
```

It uploads the latest Lambda code, sets the admin access code, refreshes the Lambda permissions,
adds missing API routes, writes `config.js` from your real resources and re-uploads the website.

## API

| Method & path | Access | Purpose |
|---|---|---|
| `GET /site` | public | Is the site ON or OFF |
| `PUT /site` | admin | Switch the site ON/OFF |
| `POST /uploads` | signed in | Pre-signed S3 form for one photo |
| `POST /analyze` | signed in | Rekognition category suggestion |
| `POST /reports` | signed in | Create a report |
| `GET /reports` | signed in | My reports |
| `GET /admin/reports` | admin | All reports |
| `PATCH /admin/reports/{id}` | admin | Update status / department / note |
