# CivicAI: Viva notes (simple explanations)

## 1. The project in 30 seconds
CivicAI lets citizens report civic problems (potholes, garbage, water leaks, broken
streetlights, fallen trees, stray animals…) with a photo. **Amazon Rekognition** looks at the
photo and suggests the category; the app maps it to the right **department** and sets a
**priority**. Citizens track the status of their reports; admins manage all reports, update
status with notes, see statistics, export CSV and can switch the whole site ON/OFF.
It is **serverless** on AWS: no EC2 servers.

## 2. Basic cloud ideas
| Term | Simple meaning |
|---|---|
| Cloud computing | Renting computing (servers, storage, databases, AI) over the internet and paying only for what you use. |
| Region | A geographic location with AWS data centres, e.g. Mumbai `ap-south-1`. We keep everything in one region. |
| Availability Zone | Separate data centres inside a region; managed services spread data across them for reliability. |
| IaaS / PaaS / SaaS | Rent raw machines (EC2) / rent a platform that runs your code (Lambda) / use finished software (Gmail). |
| Serverless | You write code and AWS runs it on demand. No servers to manage, pay per use, scales automatically. |
| Pay-as-you-go | No fixed monthly server bill; idle = nearly free. |
| Shared responsibility | AWS secures the cloud (hardware, data centres); we secure what we put *in* it (permissions, code, data). |

## 3. Every AWS service we used, and why
| Service | What it is | What it does in CivicAI |
|---|---|---|
| **IAM** | Identity & Access Management | IAM user for my console login (not root); IAM **role** giving Lambda only the permissions it needs (least privilege). |
| **Amazon S3** | Object storage | Private bucket for website files; private bucket for photos. |
| **Amazon CloudFront** | CDN (content delivery network) | Serves the website over **HTTPS**, fast, from edge locations; only CloudFront can read the website bucket (Origin Access Control). |
| **Amazon Cognito** | User sign-up/sign-in service | Stores users and hashed passwords, emails verification & reset codes, issues **JWT ID tokens**; `admins` group = admin role. |
| **Amazon API Gateway** (HTTP API) | Managed API front door | Public HTTPS endpoints, **JWT check** before Lambda runs, CORS, throttling. |
| **AWS Lambda** | Serverless functions | Python backend: upload links, AI call, save/read reports, admin checks, ON/OFF switch. |
| **Amazon DynamoDB** | Serverless NoSQL database | Table `civicai-reports`; index `OwnerIndex` to list a citizen's own reports quickly. |
| **Amazon Rekognition** | Ready-made image AI | `DetectLabels` returns things seen in the photo ("Road", "Pothole", "Garbage", 93%…). |
| **Amazon CloudWatch** | Logs & monitoring | Lambda logs for debugging errors. |
| **AWS Budgets** | Cost alerts | Zero-spend budget emails me if anything costs money. |
| **CloudFormation** (optional) | Infrastructure as Code | `infra/template.yaml` creates the same setup automatically. |

## 4. What happens when a citizen reports an issue (data flow)
1. Browser loads the site from **CloudFront** (files come from the private S3 site bucket).
2. Citizen signs in; **Cognito** checks the password and returns an **ID token** (JWT).
3. Citizen picks a photo. The browser calls `POST /uploads` with the token.
   **API Gateway** verifies the token → **Lambda** returns a **pre-signed upload form**
   (valid 5 minutes, only for that one file name, max 5 MB, images only).
4. Browser uploads the photo **directly to S3** (not through Lambda: faster and cheaper).
5. Browser calls `POST /analyze` → Lambda asks **Rekognition** for labels → matches them
   to a category with keyword rules → returns "Looks like Pothole / Road Damage (93%)".
6. Citizen confirms or changes the category, adds description and GPS location, submits
   `POST /reports` → Lambda re-checks the photo, sets department + priority, saves to **DynamoDB**.
7. Admin dashboard calls `GET /admin/reports`; Lambda confirms the user is in the Cognito
   `admins` group, then returns all reports with **short-lived photo links** (1 hour).

## 5. Security points (examiners like these)
- **No public buckets.** Website via CloudFront OAC; photos via pre-signed URLs that expire.
- **Least privilege IAM role.** Lambda can only touch our one table, our photo folder,
  Rekognition labels and reading group membership.
- **Passwords never touch our code.** Cognito stores and verifies them; we only see tokens.
- **Token checked twice for admin actions:** API Gateway validates the JWT signature/expiry;
  Lambda checks `admins` group membership live with Cognito.
- **Input validation** in Lambda (lengths, allowed categories/status, photo must belong to the user).
- **HTTPS everywhere**, **throttling** on the API, **MFA** on the root and IAM users.
- Citizens can only see **their own** reports (query by their user ID from the token).

## 6. Likely viva questions and short answers
**Q: Why didn't you use EC2?**
A: EC2 is a virtual server billed every hour even when idle, and I'd have to install,
patch and scale it. Our traffic is small and bursty, so serverless (Lambda + managed
services) is cheaper, auto-scales and needs no maintenance.

**Q: What is the difference between the root user and an IAM user?**
A: Root is the account owner with unlimited power. I protected it with MFA and use an IAM user
with only the permissions I need for daily work. If the IAM login leaks, it can be disabled
without losing the account.

**Q: What is an IAM role and how is it different from a user?**
A: A user is a person with long-term credentials. A role is a set of permissions that a
service *assumes* and gets temporary credentials for. Our Lambda uses `civicai-lambda-role`.

**Q: What is a JWT / ID token?**
A: A signed piece of JSON from Cognito containing who the user is (email, user ID, groups)
and an expiry time. API Gateway checks the signature, so it can't be faked or edited.

**Q: How does the AI work? Did you train a model?**
A: No training. Rekognition is a pre-trained image recognition service; `DetectLabels`
returns objects and scenes with confidence scores. My Lambda maps those labels to civic
categories with keyword rules and scores, and the citizen can correct the suggestion. The
admin dashboard shows how often citizens accepted the AI's suggestion.

**Q: What if the AI is wrong or unavailable?**
A: The citizen can change the category before submitting. If Rekognition fails, the app
says "AI unavailable, choose the category yourself" and still works.

**Q: Why DynamoDB and not a SQL database like RDS?**
A: Our data is simple records looked up by ID or by owner. DynamoDB is serverless,
on-demand billing, no instance running 24×7, and scales automatically. RDS runs a
database server all the time.

**Q: What is a Global Secondary Index?**
A: An extra, automatically maintained view of the table with a different key. `OwnerIndex`
(ownerId + createdAt) lets us fetch one citizen's reports, newest first, without scanning everything.

**Q: Why do photos upload directly to S3 instead of through Lambda?**
A: Lambda/API Gateway have request size limits and you pay for the time Lambda spends.
A pre-signed POST lets the browser upload straight to S3 securely, limited to one file,
images only, max 5 MB, valid 5 minutes.

**Q: What is CORS?**
A: A browser rule that blocks a page from calling another domain unless that domain allows
it. We allow only our CloudFront URL on both API Gateway and the photo bucket.

**Q: What is CloudFront and why HTTPS?**
A: A CDN that caches and serves content from locations near users. It gives free HTTPS,
which protects passwords/tokens in transit and is required for browser GPS location.

**Q: How is it scalable?**
A: Every component is managed and auto-scaling: Lambda runs more copies in parallel,
DynamoDB on-demand grows with traffic, S3/CloudFront are effectively unlimited.

**Q: How do you control cost?**
A: Pay-per-use services, free tiers, API throttling, a zero-spend budget alert, the admin
ON/OFF switch, and deleting resources after the project.

**Q: What does the ON/OFF switch do?**
A: It saves a setting in DynamoDB. When OFF, Lambda refuses every request except the
admin's switch, so citizens can't use the site and no work (or cost) happens.

**Q: How would you improve it?**
A: Map view of reports, SMS/email notifications on status change (Amazon SNS/SES),
duplicate-report detection, custom ML model (Rekognition Custom Labels / SageMaker),
a custom domain with Route 53, and CI/CD with CodePipeline or GitHub Actions.

**Q: What is Infrastructure as Code?**
A: Describing cloud resources in a file (our `infra/template.yaml`) so CloudFormation can
create, update or delete the whole setup repeatably instead of clicking in the console.
