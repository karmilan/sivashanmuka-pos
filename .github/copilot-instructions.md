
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

# UI/UX DESIGN STANDARDS – SHOP POS 

These standards apply to the entire SHOP POS application, including Billing, Products, Inventory, Purchases, Suppliers, Transfers, Returns, Cash Sessions, Reports and Settings.

## 1. Main Design Goal

Build a simple, modern, professional and customer-friendly retail POS application.

The application is used by shop owners, managers and cashiers, including employees with basic computer knowledge.

Priorities:
- Easy to understand without training.
- Fast to operate during busy shop hours.
- Comfortable for long working hours.
- Friendly for touchscreen, keyboard and mouse users.
- Clear information without unnecessary complexity.
- Consistent design throughout the application.

Do not design the application like a complicated enterprise management system.

## 2. Touchscreen and Monitor Compatibility

Every important screen must work comfortably on:
- Touchscreen POS monitors.
- Standard desktop monitors.
- Laptop screens.
- Different supported screen resolutions.

Touchscreen requirements:
- Important buttons should normally be at least 48px high.
- Use comfortable spacing between clickable controls.
- Make product cards, category buttons and payment methods easy to tap.
- Quantity increase/decrease controls must be touch-friendly.
- Avoid tiny icons as the only way to perform an action.
- Never depend on hover to reveal essential actions.

Keyboard and mouse requirements:
- All important actions must be accessible using keyboard and mouse.
- Provide sensible keyboard navigation and visible focus indicators.
- Use appropriate Enter, Escape and Tab behavior.
- Support barcode scanner keyboard input.
- Keep frequently used actions easy to access.

Responsive layout:
- Adapt layouts to available screen width.
- Avoid horizontal scrolling on normal POS screens wherever possible.
- Keep important totals and actions visible.
- Do not simply shrink desktop controls to fit smaller screens.

## 3. Visual Design and Appearance

Use a clean, modern retail application design.

Design requirements:
- Consistent colors throughout the application.
- Clear visual hierarchy.
- Readable typography.
- Good contrast between text and backgrounds.
- Consistent spacing and alignment.
- Simple icons with clear meanings.
- Professional buttons, inputs, tables and cards.
- Avoid unnecessary gradients, shadows, animations and decorative elements.

Use a consistent design system for:
- Primary actions.
- Secondary actions.
- Destructive actions.
- Form inputs.
- Dropdowns.
- Tables.
- Dialogs.
- Status indicators.
- Notifications.

Do not introduce a different visual style on every page.

## 4. Navigation and Page Layout

- Keep navigation simple and predictable.
- Use understandable menu names.
- Group related functions logically.
- Highlight the current page.
- Keep the active shop clearly visible.
- Use consistent page titles and action placement.
- Avoid unnecessary nested menus.
- Avoid adding menu items for features that are not implemented.

Users should understand where they are and what they can do next.

## 5. POS Billing Screen – Highest Priority

Billing must be optimized for speed because customers may be waiting.

Product discovery:
- Provide a prominent product search field.
- Search automatically while typing.
- Search by partial product name, SKU and barcode.
- Cashiers must not need to remember SKUs.
- Display useful matching products immediately.
- Show product name, selling price and unit clearly.
- Provide category filters using existing product categories.
- Provide touch-friendly visual product selection.
- Selecting a product should add it to the cart without unnecessary dialogs.

Barcode scanning:
- Keep barcode scanning fast and reliable.
- Focus the barcode field when appropriate.
- Return focus to barcode input after adding a scanned item.
- Do not allow normal typing in product search to be mistaken for barcode input.
- Handle repeated scans according to the product selling method.

Cart:
- Show product name, quantity, unit price and line total clearly.
- Make quantity editing simple.
- Support configured decimal precision for weighted products.
- Make removing an item easy but prevent accidental removal.
- Avoid unnecessary confirmation dialogs for ordinary cart editing.

Checkout:
- Make subtotal and payable total highly visible.
- Clearly distinguish payment methods.
- Use large payment selection controls.
- Clearly display the current selected payment method.
- Prevent accidental duplicate submission.
- Show clear success, failure and uncertain transaction states.
- Never claim a sale succeeded unless the backend confirms it.

## 6. Forms and Data Entry

- Keep forms short and straightforward.
- Use labels that ordinary shop employees understand.
- Use sensible defaults where business rules permit.
- Mark required fields clearly.
- Place related fields together.
- Avoid asking for unnecessary information.
- Use appropriate input types for dates, prices, quantities and amounts.
- Show validation errors next to the relevant fields.
- Preserve entered values when validation fails where safe.
- Do not clear an entire form because one field is invalid.

## 7. Tables and Product Lists

- Use clear column headings.
- Keep important information visible.
- Support useful search and filtering.
- Make rows readable and appropriately spaced.
- Align currency and quantity values consistently.
- Use understandable status labels.
- Provide clear empty states when no records exist.
- Avoid displaying unnecessary technical identifiers to ordinary employees.
- Keep important actions easy to locate.

## 8. Messages, Errors and Notifications

All messages must use simple, helpful language.

Prefer:
- "Product added to cart."
- "Please enter a valid quantity."
- "This product is out of stock."
- "You do not have permission to perform this action."
- "Connection lost. Please check your internet connection."

Avoid:
- Technical stack traces.
- Database error messages.
- Unexplained error codes.
- Developer terminology.
- Vague messages such as "Something went wrong" without useful guidance.

Provide:
- Loading indicators.
- Clear success feedback.
- Clear validation feedback.
- Helpful empty states.
- Network error handling.
- Confirmation for important destructive actions.

## 9. Accessibility and Usability

- Use readable font sizes.
- Maintain sufficient color contrast.
- Never communicate important status using color alone.
- Use meaningful button labels.
- Provide visible keyboard focus.
- Use semantic labels for inputs.
- Avoid unnecessary animations.
- Make important information easy to distinguish.
- Use consistent date, currency and number formatting.

## 10. Speed and Productivity

Optimize common shop operations for minimum clicks and typing.

- Prioritize frequently used actions.
- Avoid unnecessary page reloads.
- Avoid unnecessary dialogs and confirmation steps.
- Use live search where appropriate.
- Preserve useful user input.
- Keep common actions predictable.
- Avoid visual clutter.
- Do not add unnecessary animations that slow down operations.

## 11. Consistency Across the Application

Before implementing a new page:
- Inspect existing UI components and styling.
- Reuse existing components and patterns.
- Maintain consistent spacing, typography, colors and button behavior.
- Follow existing application architecture.
- Avoid duplicating components unnecessarily.

Do not redesign unrelated pages when implementing a feature.

## 12. Development Rules

- Keep UI implementation simple and maintainable.
- Do not install UI libraries without a genuine requirement.
- Do not introduce unnecessary abstractions.
- Do not add features outside the approved scope.
- Do not use fake data in production screens.
- Do not invent stock quantities, payment statuses or transaction success.
- Keep business rules and financial calculations correct.
- Never sacrifice financial or inventory integrity for visual simplicity.

## 13. Definition of a Good UI

Before considering a screen complete, check:

1. Can an employee understand it without technical knowledge?
2. Can it be operated comfortably using a touchscreen?
3. Can it be operated quickly using keyboard and mouse?
4. Are important actions easy to find?
5. Are labels and messages understandable?
6. Does it work at different monitor sizes?
7. Is unnecessary information removed?
8. Does it follow the existing application design?
9. Are loading, empty, error and success states handled?
10. Does it preserve all required business rules?

Always choose the simplest interface that allows employees to complete their work quickly, correctly and confidently.

