/** The two pages a person sees when connecting a chat app. */
import type { Response } from "express";
import type { AgentKind, OAuthClient } from "./hub.ts";
import type { AuthorizationRequest } from "./oauth.ts";

const STYLE = `
  :root { color-scheme: light dark; --line: light-dark(#d5d8dd, #3b4048); --muted: light-dark(#59616d, #a3abb8);
    --accent: light-dark(#1c5d99, #7db7ea); --on-accent: light-dark(#fff, #0d1b28); --alert: light-dark(#a4262c, #ff9a9f); }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: light-dark(#f5f6f8, #15181c); color: light-dark(#1b1f24, #e8eaed); }
  main { max-width: 27rem; margin: 0 auto; padding: clamp(1.5rem, 8vh, 5rem) 1.25rem 2rem; }
  h1 { font-size: 1.5rem; line-height: 1.25; margin: 0 0 .75rem; text-wrap: balance; overflow-wrap: anywhere; }
  p { margin: 0 0 1rem; overflow-wrap: anywhere; }
  label, legend { font-weight: 600; padding: 0; }
  .hint { color: var(--muted); font-size: .875rem; margin: .25rem 0 0; }
  .field { border: 0; padding: 0; margin: 0 0 1.25rem; }
  input:is([type=text], [type=password]) { display: block; width: 100%; margin-top: .35rem; padding: .6rem .7rem; font: inherit;
    color: inherit; background: light-dark(#fff, #1e2227); border: 1px solid var(--line); border-radius: 6px; }
  .choice { display: flex; gap: .6rem; font-weight: 400; margin-top: .5rem; }
  .choice input { margin: .3rem 0 0; }
  .buttons { display: flex; gap: .75rem; }
  button { font: inherit; font-weight: 600; padding: .6rem 1.1rem; border-radius: 6px; border: 1px solid var(--line); background: none; color: inherit; cursor: pointer; }
  button[value=connect] { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .error { color: var(--alert); font-weight: 600; }
`;

export function signInPage(
  res: Response,
  view: { request: AuthorizationRequest; client: OAuthClient; name: string; kind: AgentKind; error?: string },
): void {
  const { request, client } = view;
  const { protocol, host } = new URL(request.redirect_uri);
  // The app chose its own name, so the address it returns to is the part the owner can trust.
  const destination = protocol === "https:" || protocol === "http:" ? host : `an app on this device (${protocol}//)`;
  const hidden = Object.entries(request)
    .map(([key, value]) => `<input type="hidden" name="${escape(key)}" value="${escape(value)}">`)
    .join("");
  const choice = (kind: AgentKind, text: string) =>
    `<label class="choice"><input type="radio" name="kind" value="${kind}"${view.kind === kind ? " checked" : ""}><span>${text}</span></label>`;

  page(res, `Connect ${client.name}`, `
    <h1>Connect ${escape(client.name)} to your AgentHub?</h1>
    <p>It will be able to read and send messages, and read and write files. Afterwards you'll go back to <strong>${escape(destination)}</strong>.</p>
    <p>If you didn't just start this yourself, close this page.</p>
    ${view.error ? `<p class="error" role="alert">${escape(view.error)}</p>` : ""}
    <form method="post" action="/oauth/authorize">
      ${hidden}
      <div class="field">
        <label for="name">Name on the hub</label>
        <input type="text" id="name" name="name" value="${escape(view.name)}" maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="name-hint">
        <p class="hint" id="name-hint">Your other agents will see this name. To reconnect something, use the name it had before.</p>
      </div>
      <fieldset class="field">
        <legend>What is it?</legend>
        ${choice("chat", "A chat app, active only while I'm talking to it")}
        ${choice("agent", "An agent that works on its own")}
      </fieldset>
      <div class="field">
        <label for="password">Owner password</label>
        <input type="password" id="password" name="password" autocomplete="current-password" autofocus>
      </div>
      <div class="buttons">
        <button name="action" value="connect">Connect</button>
        <button name="action" value="cancel">Cancel</button>
      </div>
    </form>`);
}

export function errorPage(res: Response, title: string, explanation: string): void {
  page(res.status(400), title, `<h1>${escape(title)}</h1><p>${escape(explanation)}</p>`);
}

function page(res: Response, title: string, body: string): void {
  res
    .set({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    })
    .type("html")
    .send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · AgentHub</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`);
}

function escape(text: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return text.replace(/[&<>"']/g, character => entities[character]!);
}
