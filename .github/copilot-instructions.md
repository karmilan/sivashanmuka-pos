
# Sivashanmuka-POS
## GitHub Copilot Project Instructions

### Project Context
Build a production-ready POS system for one business
operating two physical shops.

SIVASHANMUKA MULTY STORE — Shop 1 (Grocery)
SIVASHANMUKA SMART SHOP — Shop 2 (Grocery + Fancy/General Retail)

### Technology Stack
- Frontend: React + TypeScript + Vite
- Styling: Tailwind CSS + shadcn/ui
- Backend: Node.js + Express + TypeScript
- Database: PostgreSQL
- ORM: Prisma
- API: REST API
- Validation: Zod
- Server state: TanStack Query

### Architecture
- Use a modular monolith architecture.
- Keep business logic inside service layers.
- Keep route handlers thin.
- Separate frontend and backend.
- Use reusable components.
- Follow TypeScript strict mode.
- Avoid unnecessary dependencies.

### Business Rules
- Maintain separate inventory for each shop.
- Use a shared product catalogue.
- Never change stock without a stock movement.
- Completed sales must preserve historical product snapshots.
- Use database transactions for financial operations.
- Prevent duplicate sales using idempotency keys.
- Never silently delete completed financial records.
- Maintain supplier and cash ledgers.
- Enforce shop-level permissions on the backend.

### Database Rules
- Use Prisma migrations.
- Use PostgreSQL NUMERIC/DECIMAL for money
  and quantities.
- Use foreign keys and unique constraints.
- Use proper indexes.
- Never use JavaScript floating-point arithmetic
  as the authoritative money calculation.
- Preserve historical transaction records.

### Security
- Validate every API request.
- Enforce backend authorization.
- Use secure authentication sessions.
- Never expose secrets in frontend code.
- Never trust shop IDs or permissions from clients.
- Record sensitive operations in audit logs.

### Development Rules
- Write maintainable, reusable code.
- Follow existing project conventions.
- Do not introduce unnecessary architecture changes.
- Do not invent business requirements.
- Ask for clarification when a business rule is undefined.
- Write tests for important business logic.
- Explain database schema changes before applying them.
- Never remove existing functionality without approval.

### Important
The approved SHOP POS – YUVA Developer
Handover Plan is provided as a PDF file:

"docs\Shop_POS_Yuva_Developer_Plan.pdf"

Do not implement features outside the approved
MVP without explicit approval.


## Development Priorities – SHOP POS YUVA

### 1. Build for non-technical shop users
- The main users have basic computer knowledge and may not be familiar with technical terms.
- Design every screen for ordinary shop owners, managers and cashiers.
- Use simple English, familiar words, clear labels and understandable instructions.
- Avoid technical jargon, complicated menus and unnecessary settings.
- Make buttons easy to identify, large enough to click and clearly labelled.
- Keep daily tasks simple, with as few steps as reasonably possible.
- Show clear success messages and helpful error messages that explain how to fix a problem.
- Prevent mistakes through sensible defaults, validation and confirmation for important actions.
- Prioritise a clean, friendly, professional interface that is easy to learn.
- Make frequent POS operations fast, especially product search, barcode scanning, checkout and payment.

### 2. Prioritise speed of development
- The goal is to complete and hand over the project as quickly as reasonably possible.
- Focus on the agreed MVP and essential business requirements.
- Implement the simplest reliable solution that meets the requirements.
- Do not over-engineer, overcomplicate or introduce unnecessary abstractions.
- Do not add features, settings, animations or UI elements that are not required.
- Avoid unnecessary refactoring, redesigning or rewriting working code.
- Reuse existing components, patterns and utilities wherever practical.
- Do not introduce new dependencies unless there is a clear benefit.
- Do not spend time creating unnecessary documentation or excessive test cases.
- Do not repeatedly inspect unrelated files or reanalyse decisions that are already settled.

### 3. Protect Copilot credits and development time
- Before starting, understand the specific task and inspect only the relevant existing code.
- Use the existing project architecture, conventions and business decisions.
- Choose a focused implementation instead of exploring multiple unnecessary approaches.
- Do not generate large amounts of code when a small change is sufficient.
- Do not make unrelated improvements while implementing a requested feature.
- Do not repeat explanations or produce lengthy progress reports.
- If a requirement is already decided in the project instructions or conversation history, follow it instead of asking again.
- Ask questions only when an important business decision is genuinely missing and cannot safely be assumed.
- If something is outside the agreed scope, do not implement it without approval.

### 4. Keep quality and reliability
- Development speed must never compromise security, data integrity, permissions or financial accuracy.
- Follow the existing developer plan and approved business rules.
- Maintain clear separation between shops and user permissions.
- Preserve existing working functionality.
- Test the affected functionality and important related business rules.
- Fix errors introduced by the implementation before reporting completion.
- Avoid unnecessary test infrastructure or broad test suites unrelated to the change.
- Never claim a feature works unless it has been verified.

### 5. Work in small, controlled tasks
- Implement only the requested task and its necessary dependencies.
- Prefer small, focused changes that are easy to review.
- Before modifying files, check for existing work and avoid overwriting unrelated changes.
- Do not run database migrations against development or production without explicit approval.
- Never expose credentials, environment variables or secrets.
- Do not commit, push or deploy unless explicitly instructed.

### 6. Communication and completion reports
When finishing a task, provide a short report using simple language:
1. What was completed.
2. Which important files or areas changed.
3. Which tests or checks passed or failed.
4. Whether anything remains incomplete.
5. The single recommended next step.

### 7. Keep the Application Simple – No Unnecessary Complexity

- Build a straightforward POS application for small and medium-sized retail shops.
- Do not design it like a large enterprise or corporate management system.
- Avoid unnecessary modules, complicated workflows, excessive configuration and advanced features that ordinary shop users do not need.
- Keep navigation simple, with only essential menus and screens.
- Prefer straightforward solutions over complicated technical designs.
- Do not introduce microservices, event-driven architecture, extra services or infrastructure unless genuinely required.
- Do not create unnecessary dashboards, reports, approval workflows or automation.
- Use simple forms with only the necessary fields.
- Keep the number of clicks and steps low for everyday tasks.
- Make the application easy to understand without technical training.
- Do not add a feature just because it might be useful in the future.
- Build for current agreed business requirements. Future enhancements can be added when requested.

**Decision rule:** If two solutions meet the same business requirement, choose the simpler, faster and easier-to-maintain solution.

**Final goal:** A reliable, affordable, fast and user-friendly POS application that shop owners and cashiers can learn quickly. Avoid complexity for complexity's sake.

Avoid technical explanations unless they are needed. Explain technical problems in language a non-technical project owner can understand.

**Main principle:** Build a reliable, professional and easy-to-use shop POS system. Prioritise essential features, simple user experience and fast delivery. Do not waste development time or Copilot credits on unnecessary complexity.