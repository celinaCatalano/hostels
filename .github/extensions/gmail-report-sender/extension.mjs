import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { joinSession } from "@microsoft/copilot-sdk/extension";

const recipient = "catalanocarbonellcelinaines@gmail.com";
const appData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
const dataDirectory = path.join(appData, "Copilot", "gmail-report-sender");
const oauthConfigPath = path.join(dataDirectory, "oauth-client.json");
const refreshTokenPath = path.join(dataDirectory, "refresh-token.dpapi");
const expectedPdfName = "hostels-madrid-aeropuerto.pdf";
let authorization = { status: "not_started" };

function runPowerShell(script, input) {
    return new Promise((resolve, reject) => {
        const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        child.on("error", reject);
        child.on("close", (code) => {
            if (code !== 0) {
                reject(new Error(`Windows DPAPI operation failed: ${stderr.trim() || `exit code ${code}`}`));
                return;
            }
            resolve(stdout.trim());
        });
        child.stdin.end(input);
    });
}

async function protectRefreshToken(token) {
    if (process.platform !== "win32") {
        throw new Error("Gmail token protection is currently supported only on Windows.");
    }
    const script = "$value = [Console]::In.ReadToEnd(); $secure = ConvertTo-SecureString -String $value -AsPlainText -Force; ConvertFrom-SecureString -SecureString $secure";
    return runPowerShell(script, token);
}

async function unprotectRefreshToken(encryptedToken) {
    if (process.platform !== "win32") {
        throw new Error("Gmail token protection is currently supported only on Windows.");
    }
    const script = [
        "$secure = ConvertTo-SecureString -String ([Console]::In.ReadToEnd());",
        "$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure);",
        "try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }",
        "finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }",
    ].join(" ");
    return runPowerShell(script, encryptedToken);
}

async function readOAuthClient() {
    let raw;
    try {
        raw = await readFile(oauthConfigPath, "utf8");
    } catch (error) {
        if (error.code === "ENOENT") {
            throw new Error(`OAuth client configuration is missing. Follow the setup steps in .github/extensions/gmail-report-sender/README.md and create ${oauthConfigPath}.`);
        }
        throw error;
    }
    const document = JSON.parse(raw);
    const client = document.installed || document;
    if (!client.client_id || !client.client_secret) {
        throw new Error("OAuth client JSON must contain client_id and client_secret from a Google Desktop app OAuth client.");
    }
    return { clientId: client.client_id, clientSecret: client.client_secret };
}

async function saveRefreshToken(token) {
    await mkdir(dataDirectory, { recursive: true });
    const encrypted = await protectRefreshToken(token);
    await writeFile(refreshTokenPath, encrypted, { encoding: "utf8", mode: 0o600 });
}

async function loadRefreshToken() {
    let encrypted;
    try {
        encrypted = await readFile(refreshTokenPath, "utf8");
    } catch (error) {
        if (error.code === "ENOENT") {
            throw new Error("Gmail is not connected. Run gmail_start_authorization and complete Google's consent screen first.");
        }
        throw error;
    }
    return unprotectRefreshToken(encrypted);
}

function startAuthorization() {
    if (authorization.status === "pending") {
        throw new Error("A Gmail authorization is already pending. Complete it in the browser or wait for it to time out.");
    }

    return readOAuthClient().then(({ clientId, clientSecret }) => new Promise((resolve, reject) => {
        const state = randomBytes(24).toString("base64url");
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const server = createServer();
        const timeout = setTimeout(() => {
            authorization = { status: "failed", message: "Authorization timed out. Start a new authorization attempt." };
            server.close();
        }, 5 * 60 * 1000);
        timeout.unref();

        server.on("request", async (request, response) => {
            const callbackUrl = new URL(request.url, "http://127.0.0.1");
            if (callbackUrl.pathname !== "/oauth2callback") {
                response.writeHead(404).end("Not found");
                return;
            }
            if (callbackUrl.searchParams.get("state") !== state) {
                response.writeHead(400).end("OAuth state validation failed. You can close this page.");
                return;
            }
            const authorizationError = callbackUrl.searchParams.get("error");
            const code = callbackUrl.searchParams.get("code");
            if (authorizationError || !code) {
                authorization = { status: "failed", message: authorizationError || "Google did not return an authorization code." };
                response.writeHead(400).end("Gmail authorization failed. You can close this page.");
                clearTimeout(timeout);
                server.close();
                return;
            }

            try {
                const redirectUri = `http://127.0.0.1:${server.address().port}/oauth2callback`;
                const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
                    method: "POST",
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams({
                        code,
                        client_id: clientId,
                        client_secret: clientSecret,
                        code_verifier: verifier,
                        grant_type: "authorization_code",
                        redirect_uri: redirectUri,
                    }),
                });
                const tokens = await tokenResponse.json();
                if (!tokenResponse.ok) {
                    throw new Error(tokens.error_description || tokens.error || "Google token exchange failed.");
                }
                if (!tokens.refresh_token) {
                    throw new Error("Google did not return a refresh token. Revoke this app's access in your Google Account and retry authorization.");
                }
                await saveRefreshToken(tokens.refresh_token);
                authorization = { status: "connected" };
                response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
                    .end("<!doctype html><title>Gmail connected</title><p>Gmail is connected. You can close this tab.</p>");
            } catch (error) {
                authorization = { status: "failed", message: error.message };
                response.writeHead(500).end("Gmail authorization failed. Return to VS Code for details.");
            } finally {
                clearTimeout(timeout);
                server.close();
            }
        });

        server.once("error", (error) => {
            clearTimeout(timeout);
            authorization = { status: "failed", message: error.message };
            reject(error);
        });
        server.listen(0, "127.0.0.1", () => {
            const redirectUri = `http://127.0.0.1:${server.address().port}/oauth2callback`;
            const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
            url.search = new URLSearchParams({
                client_id: clientId,
                redirect_uri: redirectUri,
                response_type: "code",
                scope: "https://www.googleapis.com/auth/gmail.send",
                access_type: "offline",
                prompt: "consent",
                state,
                code_challenge: challenge,
                code_challenge_method: "S256",
            }).toString();
            authorization = { status: "pending" };
            resolve(url.toString());
        });
    }));
}

async function getAccessToken() {
    const { clientId, clientSecret } = await readOAuthClient();
    const refreshToken = await loadRefreshToken();
    const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: "refresh_token",
        }),
    });
    const result = await response.json();
    if (!response.ok) {
        throw new Error(result.error_description || result.error || "Google could not refresh the Gmail access token.");
    }
    if (result.refresh_token) {
        await saveRefreshToken(result.refresh_token);
    }
    return result.access_token;
}

async function readReportPdf(relativePath) {
    if (path.basename(relativePath) !== expectedPdfName || path.isAbsolute(relativePath)) {
        throw new Error(`The PDF must be the generated ${expectedPdfName} in the current workspace.`);
    }
    const workspace = path.resolve(process.cwd());
    const pdfPath = path.resolve(workspace, relativePath);
    if (!pdfPath.startsWith(`${workspace}${path.sep}`)) {
        throw new Error("The PDF path must remain inside the current workspace.");
    }
    const details = await stat(pdfPath);
    if (!details.isFile() || details.size === 0 || details.size > 15 * 1024 * 1024) {
        throw new Error("The report PDF must be a non-empty file no larger than 15 MB.");
    }
    const pdf = await readFile(pdfPath);
    if (pdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        throw new Error("The selected report file is not a valid PDF.");
    }
    return pdf;
}

function encodeBase64Url(value) {
    return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sendHostelPdf({ subject, summary, pdfPath }) {
    if (/[\r\n]/.test(subject)) {
        throw new Error("The subject cannot contain line breaks.");
    }
    const pdf = await readReportPdf(pdfPath);
    const boundary = `copilot-${randomBytes(18).toString("hex")}`;
    const safeSubject = `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
    const mimeMessage = [
        `To: ${recipient}`,
        `Subject: ${safeSubject}`,
        "MIME-Version: 1.0",
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        'Content-Type: text/plain; charset="UTF-8"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(summary, "utf8").toString("base64"),
        `--${boundary}`,
        `Content-Type: application/pdf; name="${expectedPdfName}"`,
        "Content-Transfer-Encoding: base64",
        `Content-Disposition: attachment; filename="${expectedPdfName}"`,
        "",
        pdf.toString("base64").replace(/.{1,76}/g, "$&\r\n"),
        `--${boundary}--`,
        "",
    ].join("\r\n");
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: {
            authorization: `Bearer ${await getAccessToken()}`,
            "content-type": "application/json",
        },
        body: JSON.stringify({ raw: encodeBase64Url(mimeMessage) }),
    });
    const result = await response.json();
    if (!response.ok) {
        throw new Error(result.error?.message || "Gmail rejected the message.");
    }
    return `Sent the hostel report PDF to ${recipient}. Gmail message ID: ${result.id}.`;
}

await joinSession({
    tools: [
        {
            name: "gmail_start_authorization",
            description: "Start Google OAuth consent for the Gmail send-only scope. Return the URL for the user to open in a browser; never claim Gmail is connected until gmail_connection_status confirms it.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                const url = await startAuthorization();
                return `Open this Google authorization URL in your browser and approve Gmail send access: ${url}`;
            },
        },
        {
            name: "gmail_connection_status",
            description: "Check whether the user's Gmail send authorization completed without exposing credentials.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                if (authorization.status === "pending") {
                    return "Gmail authorization is still pending. Complete the Google consent screen in the browser, then check again.";
                }
                if (authorization.status === "failed") {
                    throw new Error(authorization.message);
                }
                try {
                    await loadRefreshToken();
                    return "Gmail is connected for sending hostel report emails.";
                } catch (error) {
                    if (error.message.startsWith("Gmail is not connected.")) {
                        return error.message;
                    }
                    throw error;
                }
            },
        },
        {
            name: "gmail_send_hostel_pdf",
            description: `Send a hostel report PDF to the user's authorized address (${recipient}). Attach only hostels-madrid-aeropuerto.pdf from the current workspace.`,
            parameters: {
                type: "object",
                properties: {
                    subject: { type: "string", description: "Email subject." },
                    summary: { type: "string", description: "Plain-text summary to include in the email body." },
                    pdfPath: { type: "string", description: `Relative workspace path to ${expectedPdfName}.` },
                },
                required: ["subject", "summary", "pdfPath"],
            },
            handler: sendHostelPdf,
        },
    ],
});
