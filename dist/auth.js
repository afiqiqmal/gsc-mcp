import { auth } from "@googleapis/searchconsole";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
const configDir = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gsc-mcp");
export const defaultKeyFile = join(configDir, "key.json");
export const tokenFile = process.env.GSC_TOKEN_FILE ?? join(configDir, "token.json");
/** How users start sign-in; the package installs from GitHub. */
export const AUTH_COMMAND = "npx -y --allow-git=all github:afiqiqmal/gsc-mcp auth";
export const scopeFor = (readOnly) => readOnly ? "https://www.googleapis.com/auth/webmasters.readonly" : "https://www.googleapis.com/auth/webmasters";
/** "service_account" for a service-account key, "oauth" for an OAuth client (Desktop app) JSON. */
export function keyKind(json) {
    if (json.type === "service_account")
        return { kind: "service_account" };
    const client = (json.installed ?? json.web);
    if (client?.client_id && client.client_secret)
        return { kind: "oauth", client };
    throw new Error('not a service-account key or an OAuth client JSON (expected "type": "service_account" or an "installed" section)');
}
export function findKeyFile() {
    return process.env.GSC_KEY_FILE ?? (existsSync(defaultKeyFile) ? defaultKeyFile : undefined) ?? process.env.GOOGLE_APPLICATION_CREDENTIALS;
}
function saveToken(tokens) {
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
}
/** Builds clients from the key file; throws with a fix the user can follow. */
export function loadCredentials(keyFile, readOnly) {
    let json;
    try {
        json = JSON.parse(readFileSync(keyFile, "utf8"));
    }
    catch (err) {
        throw new Error(`cannot read key file ${keyFile}: ${err.message}`);
    }
    const key = keyKind(json);
    if (key.kind === "service_account") {
        const email = json.client_email;
        const privateKey = json.private_key;
        return {
            kind: "service_account",
            client: new auth.JWT({ email, key: privateKey, scopes: [scopeFor(readOnly)] }),
            // "openid" is the smallest scope; PageSpeed only needs a token from the project.
            psiClient: new auth.JWT({ email, key: privateKey, scopes: ["openid"] }),
            projectId: json.project_id,
        };
    }
    if (!existsSync(tokenFile)) {
        throw new Error(`${keyFile} is an OAuth client, but you have not signed in yet. Run: ${AUTH_COMMAND}`);
    }
    let tokens;
    try {
        tokens = JSON.parse(readFileSync(tokenFile, "utf8"));
    }
    catch (err) {
        throw new Error(`cannot read ${tokenFile}: ${err.message}. Run: ${AUTH_COMMAND}`);
    }
    if (!tokens.refresh_token)
        throw new Error(`${tokenFile} has no refresh token. Run: ${AUTH_COMMAND}`);
    const client = new auth.OAuth2({ clientId: key.client.client_id, clientSecret: key.client.client_secret });
    client.setCredentials(tokens);
    // Google may rotate the refresh token; keep the stored one current.
    client.on("tokens", (t) => {
        if (t.refresh_token)
            saveToken({ ...tokens, ...t });
    });
    return { kind: "oauth", client, psiClient: client, projectId: key.client.project_id };
}
function openBrowser(url) {
    const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
    try {
        spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => { }).unref();
    }
    catch {
        // no browser launcher: the URL is printed for the user
    }
}
const AUTH_TIMEOUT_MS = 5 * 60_000;
/** `gsc-mcp auth`: browser sign-in on a loopback redirect (with PKCE), then stores the refresh token. */
export async function runAuthFlow(keyFile, readOnly) {
    if (!keyFile)
        throw new Error(`no OAuth client file. Put the Desktop-app client JSON at ${defaultKeyFile}, or set GSC_KEY_FILE.`);
    const key = keyKind(JSON.parse(readFileSync(keyFile, "utf8")));
    if (key.kind !== "oauth")
        throw new Error(`${keyFile} is a service-account key; it needs no sign-in.`);
    const state = randomBytes(16).toString("hex");
    const server = createServer();
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const redirectUri = `http://127.0.0.1:${port}`;
    const client = new auth.OAuth2({ clientId: key.client.client_id, clientSecret: key.client.client_secret, redirectUri });
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    const url = client.generateAuthUrl({
        access_type: "offline",
        // Forces a refresh token even if this client was approved before.
        prompt: "consent",
        scope: [scopeFor(readOnly), "openid"],
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
    });
    const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out after 5 minutes waiting for sign-in")), AUTH_TIMEOUT_MS);
        server.on("request", (req, res) => {
            const params = new URL(req.url ?? "/", redirectUri).searchParams;
            if (!params.has("code") && !params.has("error")) {
                res.writeHead(404).end();
                return;
            }
            const fail = (message) => {
                res.writeHead(400, { "content-type": "text/plain" }).end(`gsc-mcp sign-in failed: ${message}`);
                clearTimeout(timer);
                reject(new Error(message));
            };
            if (params.get("state") !== state)
                return fail(`state mismatch; start again with: ${AUTH_COMMAND}`);
            if (params.get("error"))
                return fail(`Google returned "${params.get("error")}"`);
            res.writeHead(200, { "content-type": "text/plain" }).end("gsc-mcp is signed in. You can close this tab.");
            clearTimeout(timer);
            resolve(params.get("code"));
        });
        console.error(`Opening your browser to sign in. If it does not open, visit:\n\n${url}\n`);
        openBrowser(url);
    }).finally(() => server.close());
    const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri });
    if (!tokens.refresh_token)
        throw new Error("Google returned no refresh token; remove gsc-mcp's access at https://myaccount.google.com/permissions and run auth again");
    saveToken(tokens);
    console.error(`Signed in (${readOnly ? "read-only" : "read and write"}). Token saved to ${tokenFile}. Restart your MCP client.`);
}
