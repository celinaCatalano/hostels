# Gmail report sender

This project extension sends the hostel comparison PDF only to the address configured in
`extension.mjs`. It requests Google's `gmail.send` OAuth scope and stores the refresh token
encrypted with Windows DPAPI in the current user's local application data directory.

## One-time Google setup

1. In Google Cloud Console, create or select a project and enable the Gmail API.
2. Configure the OAuth consent screen and add the Gmail account as a test user if the app is
   still in testing.
3. Create an OAuth client ID of type **Desktop app** and download its JSON file.
4. Create `%LOCALAPPDATA%\Copilot\gmail-report-sender\oauth-client.json` and copy the
   downloaded JSON there. Do not put this file in the repository or share its client secret.
5. In VS Code, reload Copilot extensions. Run `gmail_start_authorization`, open its returned
   URL, and approve the Gmail send permission. Then run `gmail_connection_status`.

The extension does not send an email during authorization. Sending requires an explicit
`gmail_send_hostel_pdf` call and a non-empty `hostels-madrid-aeropuerto.pdf` in the current
workspace. The file is validated as a PDF and limited to 15 MB. The Gmail refresh token is
encrypted for the current Windows user; it cannot be decrypted by another Windows account.
