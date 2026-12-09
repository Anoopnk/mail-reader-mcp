# mail-reader-mcp

A read-only MCP server for Apple Mail on macOS. It gives an agent:

- the **full body of any message, in every account type** (IMAP, Gmail, iCloud, Exchange, On My Mac), as plain text
  (HTML is converted);
- the **attachments** of a message, listed and saved into one fixed folder;
- optionally, **"check for new mail"**.

It cannot send, draft, delete, move, flag or mark mail, and cannot change accounts or mailboxes. Those tools do not
exist, and the helper app that talks to Mail has no command for them.

## How it works

```
agent ── stdio ── node dist/index.js ── one process per call ── Mail Reader MCP Helper.app ── Apple events ── Mail
```

- The server never reads Mail's files or databases, so it needs **no Full Disk Access**. Everything goes through
  Mail's own scripting interface. That is why Exchange works: Mail hands out the raw source of a message whatever
  the account type, and downloads it first if it is not on the Mac yet.
- The **helper app** (Swift, `helper/main.swift`) runs a fixed set of handlers from
  `helper/Resources/MailScripts.applescript`. Values are passed as Apple event parameters; no script text is built at
  run time. It starts itself as its own "responsible process", so the macOS permission **Automation > Mail** belongs
  to the helper app alone and not to node or to the program that starts the server.
- **The helper enforces the policy itself.** The script, the account allowlist, the attachment folder and types, the
  switch for mail checks, the security-mail rule and its word list are compiled into the executable **at build
  time**. Nothing of it is read from a file, the environment or the arguments at run time. A program that starts
  the helper directly (for example an agent with shell access that was talked into it by a mail) gets no more than
  the server gives. The app is signed with the hardened runtime and one entitlement (send Apple events), and its
  second process gets a minimal environment.
- The server parses the source ([postal-mime](https://github.com/postalsys/postal-mime)), converts HTML
  ([html-to-text](https://github.com/html-to-text/node-html-to-text)) and applies the rules below.
- If Mail is not running, the helper starts it hidden and without bringing it to the front.

## Tools

| Tool | Input | Output |
|---|---|---|
| `list_accounts` | none | name, type, enabled, allowed |
| `list_mailboxes` | `account` | mailbox names with message and unread counts |
| `list_messages` | `account`, `mailbox`, `limit` (25, max 100), `offset`, `subject_contains` or `sender_contains` | id, subject, sender, date, size, read; `total`, `more` |
| `get_message` | `id`, optional `account` + `mailbox`, `max_chars`, `offset_chars` | headers, body text, attachment list |
| `save_attachment` | `id`, `index`, optional `account` + `mailbox` | status, path, name, size |
| `check_new_mail` | optional `account` (else every allowed account, one by one) | status (only registered when switched on) |

**Message ids** are Mail's own `id` of a message. With `account` and `mailbox` the lookup is direct; with the id
alone the server asks Mail to find the message in the allowed accounts (slower with many mailboxes). The read
server `@redpop/apple-mail-mcp` returns the row number of Mail's index as its id, which is expected to be the same
number, so its fast search can feed `get_message` here. That equality is by design of Mail, not verified by this
project: check it once in the live test.

**Search** is deliberately small: a subject or sender filter inside one mailbox, answered by Mail (slow in large
mailboxes; `offset + limit` at most 500). A subject filter never returns a withheld security mail. For search across accounts keep an index-based server next to this one.

## Rules

- **Settings come from the environment, never from tool parameters.** The server reads them when it starts; the
  helper has its own copy from its build. Where the two differ, the stricter one wins, and `doctor` says so.
- **Accounts are an allowlist** (`MAIL_READER_ACCOUNTS`). Without it the server does not start. Two accounts with
  the same name are never read, because Mail addresses accounts by name.
- **Attachments** go only into `MAIL_READER_ATTACHMENT_DIR`, as a new file (`name (2).pdf` if the name exists;
  nothing is overwritten). The file type must be in the allowlist, executable and launchable types can never be
  allowed, the content must fit the type (an Office file must be a real one, not just a ZIP), and programs are
  refused under any name. There is a size limit. Saved files get the macOS quarantine mark.
- **Security mails** (login codes, password resets, sign-in links) are withheld: no body, no attachments, and the
  subject is hidden in lists. The helper decides on the subject and text as Mail has them, before anything of the
  message leaves it; the server checks the parsed text again. The check is a heuristic (word lists from redpop/apple-mail-mcp), not a guarantee.
- **Mail content is untrusted.** The server says so in its instructions and tool descriptions; the agent's host
  should still treat bodies and saved files as data.

How a body or attachment is obtained:

1. From the message source. This is the normal case.
2. Mail gives the source as text, not bytes. If the source is not plain ASCII and declares a charset other than
   UTF-8, or shows signs of damage, the body is taken from Mail's own rendering instead (`body_source: "mail"`),
   and attachments are written by Mail itself into a fresh `incoming-XXXXXX` folder inside the attachment folder,
   checked, and only then given their final name. The attachment is addressed by its position in Mail's list.
3. If Mail has no source at all, headers, text and the attachment list come from Mail's own properties.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MAIL_READER_ACCOUNTS` | required | Account names as Mail shows them, comma-separated; `*` for all. `On My Mac` is the local mailboxes |
| `MAIL_READER_SAVE_ATTACHMENTS` | `true` | `false` removes `save_attachment` |
| `MAIL_READER_ATTACHMENT_DIR` | `~/Documents/MailAttachments` | The only folder files are written to |
| `MAIL_READER_ATTACHMENT_MAX_BYTES` | `20971520` | Largest attachment saved |
| `MAIL_READER_ATTACHMENT_TYPES` | `pdf,png,jpg,jpeg,gif,heic,webp,txt,csv,md,ics,vcf,docx,xlsx,pptx,odt,ods` | Allowed extensions |
| `MAIL_READER_MAX_MESSAGE_BYTES` | `31457280` | Larger messages are refused before download |
| `MAIL_READER_MAX_BODY_CHARS` | `100000` | Most body characters per call |
| `MAIL_READER_ALLOW_CHECK` | `false` | `true` adds `check_new_mail` |
| `MAIL_READER_WITHHOLD_SECURITY` | `true` | `false` shows security mails |
| `MAIL_READER_HELPER` | `helper/build/Mail Reader MCP Helper.app` | Path to the helper app |

Built into the helper (**changing them needs `npm run build:helper` and a new Mail permission**):
`MAIL_READER_ACCOUNTS`, `MAIL_READER_ALLOW_CHECK`, `MAIL_READER_WITHHOLD_SECURITY`, `MAIL_READER_SAVE_ATTACHMENTS`,
`MAIL_READER_ATTACHMENT_DIR`, `MAIL_READER_ATTACHMENT_TYPES`. Give the server the same values. The size and length
limits are the server's alone.

## Build

Needs Node 24 and the Xcode command line tools.

```bash
npm ci                 # pinned dependencies from package-lock.json
npm run build          # TypeScript -> dist/
npm test               # synthetic fixtures, a fake helper, and refusal tests of a test build of the helper; never contacts Mail

# the helper, with its policy (same variables and values as the server will get):
MAIL_READER_ACCOUNTS='Account One,Account Two' \
MAIL_READER_ATTACHMENT_DIR="$HOME/Documents/MailAttachments" \
MAIL_READER_ALLOW_CHECK=false \
npm run build:helper   # helper/build/Mail Reader MCP Helper.app, ad-hoc signature, hardened runtime
```

The build prints the policy it compiled in. The signature is ad hoc and changes with every build, so **after each
`build:helper` macOS asks for the Mail permission again**.

## Set up

```bash
export MAIL_READER_ACCOUNTS='Account One,Account Two'
node dist/index.js grant    # macOS asks: allow "Mail Reader MCP Helper" to control Mail
node dist/index.js doctor   # helper, its policy vs. this configuration, permission, account names (no mail is read)
```

Hermes (replace `<profile>` and the account names; the same values as in the helper build):

```bash
hermes -p <profile> config set mcp_servers.mail-reader-mcp '{
  "command": "/opt/homebrew/opt/node@24/bin/node",
  "args": ["/path/to/mail-reader-mcp/dist/index.js"],
  "cwd": "/path/to/mail-reader-mcp",
  "env": {
    "MAIL_READER_ACCOUNTS": "Account One,Account Two",
    "MAIL_READER_ATTACHMENT_DIR": "/Users/<you>/Documents/MailAttachments",
    "MAIL_READER_ALLOW_CHECK": "false"
  },
  "tools": {"include": ["list_accounts", "list_mailboxes", "list_messages", "get_message", "save_attachment"]}
}'
```

To let the agent fetch mail: build the helper and start the server with `MAIL_READER_ALLOW_CHECK=true`, and add
`"check_new_mail"` to `tools.include`.

## Residual risks

- **Any program running as the same macOS user can start the helper app** once the permission is granted. It is
  bound by the policy compiled into the helper: the allowed accounts only, no security mails, files only of the
  allowed types into `incoming-XXXXXX` folders of the attachment folder, mail checks only if built in. What it can
  do beyond the server: read messages of the allowed accounts without the server's size and length limits, and
  leave attachments in `incoming-*` folders. Mail of the allowed accounts is therefore readable by anything that
  runs as this user and finds the helper; choose the account list with that in mind.
- **The positive case of saving through Mail is the one path no test here can run**: the helper only lets Mail write
  into a slot folder that is real, private (0700), owned by the user and directly inside the attachment folder.
- **A program of this user can also replace the helper app** with its own build. macOS then asks for the Mail
  permission again, under the same name; a permission prompt for "Mail Reader MCP Helper" that you did not cause by
  rebuilding is a warning sign.
- **The helper's security-mail check sees the subject and the text as Mail renders it.** If Mail renders no text
  (rare), only the subject decides there; the server's second check on the parsed source still applies for calls
  through the server.
- **Reading a message makes Mail download it** if it was not on the Mac, and Mail keeps it.
- **The security-mail check is a heuristic** and can miss a mail or withhold an ordinary one.
- **Saved files are untrusted.** A PDF or Office file can still be hostile; the checks only keep programs out.
- **Not yet proven on a real mailbox** (the project was built without access to any mail): see the live test.

## Live test (once, by the user)

1. `doctor` shows `Mail permission: granted`, `helper policy: same as this configuration`, and every account with
   the right allowed state.
2. `list_mailboxes` for an IMAP account and for the Exchange account: nested folders appear with their full path,
   and `list_messages` works on a nested one.
3. `list_messages` on an inbox: newest first, dates and senders right.
4. `get_message` on: a plain mail, an HTML newsletter, a mail with umlauts, an **Exchange** mail, a mail that was
   never opened on this Mac. Check `body_source` and that the text is complete and readable.
5. `get_message` with only an id taken from the other mail server's search: the same message comes back.
6. `save_attachment` for a PDF (IMAP and Exchange): the file opens. Save it twice: the second gets ` (2)`.
7. A login-code mail is withheld; a `.zip` or `.html` attachment is refused.
8. With Mail quit: a call starts Mail hidden, without a window coming to the front.
9. **Reading must not change anything:** note the unread count of a mailbox and pick an unread message; call
   `list_messages`, `get_message` and `save_attachment` on it; in Mail the message is still unread and the count
   is the same.
10. Direct helper call for an account that is not in the list is refused:
    `echo '{"args":["<other account>"]}' | "helper/build/Mail Reader MCP Helper.app/Contents/MacOS/mail-reader-helper" mailboxes`
    answers `ACCOUNT_NOT_ALLOWED`.
11. If `On My Mac` is in the account list: `list_mailboxes` for it shows only local mailboxes, and a `get_message`
    with `account: "On My Mac"` and the mailbox name of another account (for example `INBOX`) does not return a
    message of an account that is not allowed.

## Credits

- [redpop/apple-mail-mcp](https://github.com/redpop/apple-mail-mcp) (MIT, Martin Alker): security-mail word lists and
  matcher, file-name and file-type rules, the slot folder pattern, the helper-app permission model, and the
  principle that settings never come from tool parameters.
- postal-mime (MIT-0), html-to-text (MIT), @modelcontextprotocol/server (Apache-2.0), zod (MIT).
