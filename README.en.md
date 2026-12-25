# ZhiXu CRM · 2.2.0

[简体中文](README.md) · **English**　|　[Company server](docs/install.en.md) · [Local trial](docs/quickstart.en.md) · [Linux or cloud](docs/cloud-deployment.en.md) · [License](LICENSE)

ZhiXu CRM (智序 CRM) helps small teams track customers, quotes, orders, inventory and payments. **Install it once on a company server.** Sales, warehouse and finance staff can all open the same HTTPS address in a browser. Each person signs in with their own account and sees only the records their role allows.

The interface is currently in Simplified Chinese. The English guides include the Chinese button labels so you can follow along on screen.

## Version 2.2 · Review orders with your team

Attach up to four photos to a sales order. A reviewer can compare the order with the customer's request, then move the chat window beside the order and quote a specific message when asking a colleague for clarification. Paper orders submitted for review through image capture or the AI assistant keep the corresponding image for comparison.

Open **内部聊天** (Team chat) to send a file or start a shared text document. Both participants can edit UTF-8 TXT, Markdown, CSV and TSV files up to 256 KiB. Other files are available for download. Messages and replies remain available after a restart.

[Download the 2.2.0 source](https://github.com/yanglei31537/ZhiXu-CRM/archive/refs/tags/v2.2.0.zip) · [Windows server setup](docs/install.en.md) · [Linux deployment](docs/cloud-deployment.en.md)

Before upgrading, back up the database, attachments and recovery configuration. Verify the upgrade and restore on a separate copy.

## Version 2.1 · From inquiry to payment

**What if a customer wants 50% more stock and pays a month later?** Open [接单推演](docs/growth/decision.en.md) from a quotation. Compare two sets of terms with declining the order. Check estimated gross profit, available stock, incoming purchases and daily cash needs over 90 days. You can save a private scenario or ask the service to review it and create a task for you. No orders, reservations or payments are posted.

Open **销售 → 经营中心** (Sales → Operations). Start with the [guided example and eleven tools](docs/growth/README.md) in Chinese.

- Claim new inquiries, review unassigned email, schedule follow-ups and track opportunities by owner and month.
- Check available stock, inbound purchases and credit before converting a quote. Compare quote versions and record a customer response. Staff confirm the order and can reserve stock in the same transaction.
- Review repeat purchases, link returns and refunds to service cases, and consolidate duplicate customer files without losing original references.
- Test the effect of late payments, changes in material cost or a new order without posting transactions.
- Save a mapping per source and export version. Split large CSV files on the client, validate each package, approve it and reconcile the committed rows.

An administrator can copy either of two sales permission sets into a custom role. Neither grants product editing. The tools work without a cloud model. The optional desktop preview starts with separate local data. Only the preview lets its administrator create the fictional sample company in an empty database. Check `package.json` for the version in your copy of the source.

## Choose a starting point

| I want to… | Start here |
| --- | --- |
| Explore the system on one computer | [Run a local trial](docs/quickstart.en.md) with Docker Compose and a fresh PostgreSQL database. |
| Share one system across offices or departments | [Install a Windows company server](docs/install.en.md) and connect through a browser. |
| Use an existing Linux server or cloud VM | [Deploy the container](docs/cloud-deployment.en.md) with private PostgreSQL, persistent storage and an HTTPS proxy. |
| Join an existing company | [Sign in as an employee](docs/install.en.md#employee). A desktop client is optional. |

[Download current source](https://github.com/yanglei31537/ZhiXu-CRM/archive/refs/heads/main.zip) · [Official repository](https://github.com/yanglei31537/ZhiXu-CRM)

The source archive includes the server, web interface, desktop entry points and build scripts. Windows installers must be built separately. The archive contains no preconfigured company database, customer files, passwords or service keys.

**Security update.** Version `v1.2.0` includes login protection, Windows gateway timeouts and [pre-release security checks](docs/security-checks.md#english). Existing installations and the old tag remain unchanged. Pin and record the commit you tested before deployment.

## What teams can do

| Area | Examples |
| --- | --- |
| Sales | Track contacts, opportunities and follow-ups. Prepare quotes and review order history. |
| Purchasing and inventory | Receive purchases, check stock movements, reserve goods and process shipments and returns. |
| Finance | Track receivables, payables, receipts, payments, invoices and reports. |
| Data import | Check Excel and CSV files, search and group rows, review the results and approve imports. |
| AI assistant | Query authorized records, analyze data and prepare drafts for confirmation. Configure a model provider first. |
| Shared email | Match incoming messages to contacts, track read status and draft replies. Configure inbound and outbound mail separately. |

Next.js and TypeScript serve the application. PostgreSQL stores business records. A Rust command-line tool handles selected spreadsheet checks, filters and calculations. Business services enforce permissions, review and database writes. Spreadsheet processing time alone does not measure a complete import.

## What changed in 1.2.0

- The [AI assistant](docs/assistant-batch.md) can prepare several linked actions and create sales orders from text. It checks stated totals against line items and waits for employee confirmation.
- Preview up to 200 spreadsheet rows and confirm up to 10 actions at a time. The assistant respects employee permissions for custom modules, checks access again on submission and records the employee in the audit log.
- Product codes can contain Chinese characters. Import checks flag possible category rows when parent and child codes occur in the same data set.

## What changed in 1.1.0

- Filters wrap in narrow windows. Long forms scroll vertically and wide tables scroll horizontally. Select the ZhiXu logo to return to the workspace.
- Filter products and suppliers by field. Add custom fields and modules from business screens. For a value to affect settlement, configure the relevant rules and approvals.
- Update profile photos, manage AI services in one place and open the desktop assistant in its own window.
- Download the activity log as TXT or Excel for a chosen date range.

Before upgrading, back up the database, attachments and configuration. Keep the encryption key safe and test the upgrade on an isolated copy.

## Access and privacy

Company owners manage their organization. Administrators manage members and services within their authority. Finance, warehouse, operations, review and read-only roles can be tailored to a team. Windows maintenance privileges alone do not grant access to customers, orders or secrets.

Reading customer email requires company access and permissions for customer records, relationships and email. Sending requires an additional permission. An incoming message does not count as a completed follow-up.

Use fictional records for testing. Check your organization's data policy before connecting an external model, mailbox or storage service. See the [user guide](docs/user-guide.md) and [security notes](SECURITY.md) in Chinese.

## Free self-use and restrictions

ZhiXu CRM is **source-available** under a custom license. It allows free personal use and internal business operations. A shop can sell its own products while using ZhiXu to manage orders. A company may pay its staff and purchase ordinary infrastructure for its own operations.

- You may not sell or otherwise monetize the software, original or modified, directly or indirectly. This includes paid hosting, access, APIs, deployment, customization, support, training, advertising, referral fees and bundling.
- If you change the code, publish the complete corresponding source free of charge under the same terms by the earliest of first use, delivery, distribution or provision of access, including internal use. Include change notes, dates and build instructions. Ordinary configuration and entering business data do not require source publication.
- Keep attribution, the license, third-party notices and the official repository link. Never publish business records, credentials, backups or private configuration.
- If someone charged you for a copy, preserve the listing and receipt privately. Report it to the platform. Share only public, redacted information in GitHub issues.

The [Chinese license text](LICENSE) governs. The license is not OSI-approved. [Third-party components](THIRD_PARTY.md) retain their own terms.
