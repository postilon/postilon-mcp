# @postilon/mcp

[Model Context Protocol](https://modelcontextprotocol.io) server for the [Postilon](https://postilon.com) transactional email API. It lets AI assistants such as Claude Desktop, Claude Code and Cursor send email, follow its delivery, read inbound email, manage templates and domains, and work with your Audience, broadcasts, automations and inboxes in your Postilon workspace.

Postilon also runs this server for you at `https://mcp.postilon.com/mcp`: add that address to Claude, ChatGPT, Cursor or another client that supports remote servers and sign in, with nothing to install and no API key. The rest of this page is about running it on your own computer.

Full documentation: [postilon.com/docs/mcp](https://postilon.com/docs/mcp). Needs Node.js 18 or later.

## Get an API key

In the Postilon dashboard, open **API Keys** and create a key.

- Start with a `ps_test_…` key: emails are accepted and reported like real ones, but nothing is delivered and nothing counts toward your plan.
- A `ps_live_…` key sends real mail from a [verified domain](https://postilon.com/docs/domains). Your assistant can then send email to anyone, so review what it sends.
- A key with **sending access** can only use the email tools; every other tool needs **full access**.
- Broadcasts, automations and the Audience can send real email, so changing them (and replying from an inbox) needs a `ps_live_…` key; a `ps_test_…` key can only read them.

## Configuration

| Environment variable | Description |
| --- | --- |
| `POSTILON_API_KEY` | Your API key (required). |
| `POSTILON_FROM` | Sender used when the assistant gives none, such as `Acme <hello@acme.com>`. |
| `POSTILON_REPLY_TO` | Reply-to address used when the assistant gives none. |
| `POSTILON_BASE_URL` | API base URL; defaults to `https://api.postilon.com`. |

### Claude Desktop

Open **Settings → Developer → Edit Config** and add:

```json
{
  "mcpServers": {
    "postilon": {
      "command": "npx",
      "args": ["-y", "@postilon/mcp"],
      "env": {
        "POSTILON_API_KEY": "ps_test_…",
        "POSTILON_FROM": "Acme <hello@acme.com>"
      }
    }
  }
}
```

Restart Claude Desktop to load it.

### Cursor

Add the same entry to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "postilon": {
      "command": "npx",
      "args": ["-y", "@postilon/mcp"],
      "env": {
        "POSTILON_API_KEY": "ps_test_…",
        "POSTILON_FROM": "Acme <hello@acme.com>"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add postilon -e POSTILON_API_KEY=ps_test_… -e POSTILON_FROM="Acme <hello@acme.com>" -- npx -y @postilon/mcp
```

## Tools

| Tool | Description |
| --- | --- |
| `send_email` | Send one email: HTML and/or text, or a template with variables; cc, bcc, reply-to, scheduling, expiry, a template language, a topic, a throttle, a digest, a sending stream and an idempotency key. |
| `check_email` | Check an email's content for broken links and what hurts delivery, before sending it. |
| `validate_emails` | Tell whether mail to up to 100 addresses is likely to arrive, without sending any. 40 credits per address, on a paid plan. |
| `send_batch` | Send up to 1,000 emails in one request: shared content with a `batch` of recipients, each with its own variables and optional `scheduled_at`, or `emails`, each a whole email with its own sender, recipients and content (as Resend's batch send, no attachments). |
| `get_email` | Get an email with its status and events. |
| `list_emails` | List emails, filtered by status, search text, source, stream or age. |
| `reschedule_email` | Move a scheduled email to another time. |
| `cancel_email` | Cancel a queued or scheduled email. |
| `list_domains` | List sending domains and their verification status. |
| `get_domain` | Get a domain with its DNS records. |
| `get_dmarc_report` | Get what mail providers reported about the mail sent in a domain's name, by sender, and its DMARC record. |
| `add_domain` | Add a sending domain, optionally with its return path subdomain (`custom_return_path`) and `tls`. |
| `update_domain` | Change whether a domain's email may go to servers without TLS (`tls`). |
| `verify_domain` | Check a domain's DNS records now. |
| `list_inbound` | List received email. |
| `get_inbound` | Get a received email with its headers and authentication results. |
| `list_templates` | List templates, all or in one folder, with their status (draft or published). |
| `get_template` | Get a template's draft, and whether it differs from the published version. |
| `create_template` | Create a draft template with `{{ variable }}` placeholders, typed variables (string or number, with a fallback, or list) and an optional alias. |
| `update_template` | Change a template's draft or its alias. |
| `publish_template` | Publish a template's draft; emails sent with the template use the published version. |
| `duplicate_template` | Copy a template into a new draft. |
| `delete_template` | Delete a template. |
| `get_tracking_domain` | Get a domain's tracking subdomain and the CNAME it needs. |
| `set_tracking_domain` | Give a domain a tracking subdomain, such as `links.acme.com`. |
| `get_analytics` | Count emails per day with totals, rates and a breakdown per sender domain. |
| `list_contacts` | List contacts, searched or limited to one segment. |
| `get_contact` | Get a contact by ID or address. |
| `create_contact` | Add a contact, with properties, segments, topic subscriptions and how they agreed. |
| `update_contact` | Change a contact; properties are merged. |
| `list_contact_consents` | List a contact's consent records: each opt-in and opt-out. |
| `delete_contact` | Delete a contact. |
| `add_contact_to_segment` | Add a contact to a segment. |
| `remove_contact_from_segment` | Remove a contact from a segment. |
| `list_segments` | List segments with their contact counts. |
| `create_segment` | Create a segment, filled by hand or, with `conditions`, by rules. |
| `list_topics` | List the topics contacts can subscribe to. |
| `list_forms` | List signup forms with their page and number of signups. |
| `list_form_submissions` | List a form's signups, pending or confirmed. |
| `get_marketing_usage` | Get Audience and broadcast usage against the plan. |
| `list_broadcasts` | List broadcasts and their status. |
| `get_broadcast` | Get a broadcast with its content, stats and `status_reason`. |
| `create_broadcast` | Save a broadcast as a draft. |
| `update_broadcast` | Change a draft broadcast. |
| `send_broadcast` | Send a broadcast to its segment now, or schedule it. Sends real email. |
| `send_broadcast_test` | Send a broadcast to up to 5 addresses as a test. Sends real email. |
| `cancel_broadcast` | Cancel a scheduled broadcast, or the unsent emails of a sent one. |
| `list_automations` | List automations and their status. |
| `get_automation` | Get an automation with its trigger, steps (branches, wait for event, topic, skip repeats and delete contact steps included) and stats. |
| `create_automation` | Save an automation as a draft; it sends nothing until it is activated. |
| `update_automation` | Change a draft or paused automation; of an active one only the name. |
| `activate_automation` | Check an automation and turn it on; its runs then send real email. |
| `pause_automation` | Pause an active automation; its runs wait until it is active again. |
| `list_automation_runs` | List an automation's runs, filtered by status, with the steps each went through, the branch it took, the events it waited for and its retries. |
| `retry_automation_run` | Retry a failed or `quota_exceeded` run without sending the event again. The run can send real email. |
| `send_automation_step_test` | Send an automation's email step to up to 5 addresses as a test, with an optional sample event payload. Sends real email. |
| `send_event` | Send a custom event for a contact, with an idempotency key; it starts the automations it triggers, which can send real email. |
| `list_events` | List custom events and how many were received. |
| `list_inboxes` | List inboxes with their unread counts. |
| `list_threads` | List an inbox's threads, by folder, label, read state or search text. |
| `get_thread` | Get a thread with its messages. |
| `reply_to_thread_email` | Reply to a message in a thread. Sends real email. |
| `update_thread` | Mark a thread read or unread, move it to another folder, or assign it to a member. |
| `create_inbox` | Create an inbox for an address on an inbound domain. |
| `send_inbox_email` | Send a new email from an inbox, starting a thread. Sends real email. |
| `forward_thread_email` | Forward a message of a thread, with its attachments. Sends real email. |
| `list_drafts` | List an inbox's drafts with their content. |
| `create_draft` | Write a reply or a new email as a draft for a person to check; it sends nothing. |
| `update_draft` | Change a draft. |
| `send_draft` | Send a draft from its inbox. Sends real email. |
| `delete_draft` | Discard a draft. |
| `list_labels` | List an inbox's labels. |
| `create_label` | Create a label in an inbox. |
| `set_thread_labels` | Replace a thread's labels. |
| `list_webhooks` | List webhook endpoints, without their signing secrets. |
| `update_webhook` | Change a webhook's events, or turn it on or off. Create webhooks in the dashboard. |
| `delete_webhook` | Delete a webhook endpoint. |
| `test_webhook` | Send a test event to an endpoint and get its response status. |
| `list_webhook_deliveries` | List what was posted to webhook endpoints, with response status, attempts and last error. |
| `replay_webhook_delivery` | Send one webhook delivery again. |
| `list_suppressions` | List addresses that get no more email, with the reason. |
| `add_suppression` | Stop email to an address, in one stream or in all. |
| `remove_suppression` | Allow email to an address again. |

The template tools and `send_email`'s `template_id` take a template's ID or its alias.

Lists return 20 items unless the assistant asks for more. Every tool answers with the API's JSON response, or with the API's error (`403 domain_not_verified: …`) so the assistant can explain or fix it.

## Example prompts

> Send jane@example.com a short note saying the invoice is attached to her account, and tell me when it's delivered.

> Did any email bounce in the last 7 days? Show me who and why.

> Create a welcome template with a first_name variable, then send it to these three addresses.

> Add the domain mail.acme.com and tell me which DNS records to create.

> Draft a broadcast for the Customers segment announcing our new pricing, and send me a test first.

> Which unread threads in support@reply.acme.com are about refunds?

## Use it in your own server

The package also exports `createServer`, which builds the MCP server around a client of [`@postilon/node`](https://www.npmjs.com/package/@postilon/node):

```ts
import { createServer } from "@postilon/mcp";
import { Postilon } from "@postilon/node";

const server = createServer(new Postilon(process.env.POSTILON_API_KEY!), { defaultFrom: "hello@acme.com" });
// await server.connect(transport);
```

## License

MIT
