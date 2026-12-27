import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BlipClient } from "../src/blip/client";
import { createServer } from "../src/server";
import { FakeBlip } from "./fake-blip";

const dir = mkdtempSync(join(tmpdir(), "blip-mcp-test-"));
const socket = join(dir, "sock");
const outbox = join(dir, "outbox");
const fileA = join(dir, "grade_v3.mov");
const fileB = join(dir, "stills");
writeFileSync(fileA, Buffer.alloc(5000));
mkdirSync(fileB);
writeFileSync(join(dir, "unreadable.bin"), "x");

const blip = new FakeBlip();
let mcp: Client;

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = (await mcp.callTool({ name, arguments: args })) as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  const text = result.content[0].text;
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // Plain-text result.
  }
  return { data, text, isError: Boolean(result.isError) };
}

before(async () => {
  await blip.listen(socket);
  const server = createServer({ client: new BlipClient({ endpoint: socket }), outboxRoot: outbox });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);
});

after(async () => {
  await mcp.close();
  await blip.close();
});

test("lists the tools", async () => {
  const { tools } = await mcp.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      "blip_control_transfer",
      "blip_list_recipients",
      "blip_list_transfers",
      "blip_remove_transfer",
      "blip_respond_to_transfer",
      "blip_search_people",
      "blip_send_files",
      "blip_send_text",
      "blip_status",
      "blip_update_settings",
      "blip_wait_for_transfer",
    ],
  );
});

test("status shows the account and device", async () => {
  const { data } = await call("blip_status");
  assert.equal(data.signed_in_as, "me@example.com");
  assert.equal(data.this_device, "Studio Mac");
  assert.equal(data.transfers.waiting_for_your_response, 1);
});

test("recipients: own devices first, this device left out", async () => {
  const { data } = await call("blip_list_recipients");
  assert.deepEqual(
    data.recipients.map((r: any) => r.name),
    ["My Phone", "Old Laptop", "Ana Client"],
  );
  assert.equal(data.recipients[0].id, "user-me/dev-phone");
  const online = await call("blip_list_recipients", { online_only: true });
  assert.equal(online.data.recipients.length, 2);
});

test("sends files to a device by name and completes", async () => {
  const { data, isError, text } = await call("blip_send_files", { recipient: "my phone", paths: [fileA, fileB] });
  assert.equal(isError, false, text);
  assert.equal(data.sent_to, "My Phone");
  const id = data.transfer.id;
  const names = blip.events.filter((e) => e.payload.transfer_id === id).map((e) => e.name);
  assert.deepEqual(names, [
    "event.TransferCreateRequested",
    "event.TransferAddContentRequested",
    "event.TransferInviteRequested",
    "event.TransferDismiss",
  ]);
  const invite = blip.events.find((e) => e.name === "event.TransferInviteRequested" && e.payload.transfer_id === id)!;
  assert.deepEqual(invite.payload.peer_id, { user_id: "user-me", device_id: "dev-phone" });
  const waited = await call("blip_wait_for_transfer", { transfer_id: id, timeout_seconds: 5 });
  assert.equal(waited.data.finished, true);
  assert.equal(waited.data.transfer.status, "Sent");
  assert.equal(waited.data.transfer.percent, 100);
});

test("sends to a contact by email, addressed by user only", async () => {
  const { data } = await call("blip_send_files", { recipient: "ana@example.com", paths: [fileA] });
  const invite = blip.events.filter((e) => e.name === "event.TransferInviteRequested").at(-1)!;
  assert.equal(invite.payload.transfer_id, data.transfer.id);
  assert.deepEqual(invite.payload.peer_id, { user_id: "user-ana", device_id: "" });
});

test("refuses unknown recipients, relative and missing paths, and sends nothing", async () => {
  const before = blip.events.length;
  assert.match((await call("blip_send_files", { recipient: "nobody", paths: [fileA] })).text, /No recipient/);
  assert.match((await call("blip_send_files", { recipient: "My Phone", paths: ["rel.mov"] })).text, /absolute/);
  const missing = await call("blip_send_files", { recipient: "My Phone", paths: [join(dir, "nope.mov")] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Not found/);
  assert.equal(blip.events.length, before);
});

test("reports a file Blip can't read as a failure", async () => {
  const result = await call("blip_send_files", { recipient: "My Phone", paths: [join(dir, "unreadable.bin")] });
  assert.equal(result.isError, true);
  assert.match(result.text, /can't read/);
});

test("search finds a stranger, who can then be sent text", async () => {
  const found = await call("blip_search_people", { query: "bo@example" });
  assert.deepEqual(found.data.people.map((p: any) => p.id), ["user-bo"]);
  const sent = await call("blip_send_text", { recipient: "Bo Stranger", text: "https://example.com/review link" });
  assert.equal(sent.isError, false, sent.text);
  const file = join(outbox, sent.data.transfer_id, sent.data.file_name);
  assert.equal(readFileSync(file, "utf8"), "https://example.com/review link");
  assert.equal(sent.data.file_name, "https---example.com-review link.txt");
  assert.ok(blip.events.some((e) => e.name === "event.AbandonSearch"));
});

test("accepts an incoming transfer into a folder", async () => {
  const waiting = await call("blip_list_transfers", { show: "needs_response" });
  assert.equal(waiting.data.transfers[0].id, "INCOMING-1");
  const result = await call("blip_respond_to_transfer", { transfer_id: "INCOMING-1", action: "accept", save_path: dir });
  assert.match(result.text, /Accepted "notes.pdf" from Ana Client/);
  assert.equal(blip.events.at(-1)!.payload.save_path, dir);
  const again = await call("blip_respond_to_transfer", { transfer_id: "INCOMING-1", action: "decline" });
  assert.equal(again.isError, true);
});

test("pause, resume, cancel and remove follow the transfer's state", async () => {
  blip.stepMs = 400;
  const { data } = await call("blip_send_files", { recipient: "My Phone", paths: [fileA] });
  const id = data.transfer.id;
  await call("blip_wait_for_transfer", { transfer_id: id, timeout_seconds: 1 });
  assert.equal((await call("blip_control_transfer", { transfer_id: id, action: "resume" })).isError, true);
  assert.match((await call("blip_control_transfer", { transfer_id: id, action: "pause" })).text, /Paused/);
  assert.match((await call("blip_control_transfer", { transfer_id: id, action: "resume" })).text, /Resumed/);
  assert.equal((await call("blip_remove_transfer", { transfer_id: id })).isError, true);
  assert.match((await call("blip_control_transfer", { transfer_id: id, action: "cancel" })).text, /Canceled/);
  assert.equal((await call("blip_remove_transfer", { transfer_id: id, delete_files: true })).isError, true);
  assert.match((await call("blip_remove_transfer", { transfer_id: id })).text, /Removed/);
  assert.equal(blip.state.transfers[id], undefined);
  blip.stepMs = 30;
});

test("settings change only what is passed", async () => {
  const result = await call("blip_update_settings", { auto_accept: false, upload_limit_mbps: 50 });
  assert.equal(result.isError, false, result.text);
  assert.equal(blip.state.config.auto_accept_disabled, true);
  assert.equal(blip.state.config.limit_upload_mbps, 50);
  assert.equal(blip.state.config.limit_download_mbps, 0);
  assert.equal((await call("blip_update_settings", {})).isError, true);
});

test("says so when Blip isn't signed in or was updated", async () => {
  const auth = blip.state.auth;
  blip.state.auth = {};
  assert.match((await call("blip_status")).text, /isn't signed in/);
  blip.state.auth = auth;
  blip.state.version = 2;
  assert.match((await call("blip_status")).text, /isn't supported/);
  blip.state.version = 1;
});

test("the built bundle runs over stdio", async () => {
  const bundle = join(import.meta.dirname, "..", "dist", "index.js");
  if (!existsSync(bundle)) return; // `npm run build` first.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundle],
    env: { ...process.env, BLIP_ENDPOINT: socket, BLIP_MCP_HOME: dir } as Record<string, string>,
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  const result = (await client.callTool({ name: "blip_list_recipients", arguments: {} })) as any;
  assert.match(result.content[0].text, /My Phone/);
  await client.close();
});

// The Windows helper is plain PowerShell + C#, so PowerShell on any platform can exercise it.
// It always runs on Windows; elsewhere set BLIP_TEST_PWSH to a PowerShell executable to run it.
const skipHelper = !process.env.BLIP_TEST_PWSH && process.platform !== "win32";

test("the Windows helper relays calls to Blip's socket", { skip: skipHelper }, async () => {
  const client = new BlipClient({ endpoint: socket, bridgePowerShell: process.env.BLIP_TEST_PWSH });
  const server = createServer({ client, outboxRoot: outbox });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const viaBridge = new Client({ name: "test", version: "0" });
  await viaBridge.connect(b);
  const run = async (name: string, args: Record<string, unknown>) =>
    ((await viaBridge.callTool({ name, arguments: args })) as any).content[0].text as string;
  try {
    assert.match(await run("blip_list_recipients", {}), /My Phone/);
    const sent = JSON.parse(await run("blip_send_files", { recipient: "My Phone", paths: [fileA] }));
    // A long-poll through the helper, with another call running beside it.
    const [waited, status] = await Promise.all([
      run("blip_wait_for_transfer", { transfer_id: sent.transfer.id, timeout_seconds: 5 }),
      run("blip_status", {}),
    ]);
    assert.equal(JSON.parse(waited).transfer.status, "Sent");
    assert.match(status, /me@example.com/);

    // Blip not listening is told apart from a helper failure, so Blip gets started.
    let launched = 0;
    const offline = new BlipClient({
      endpoint: join(dir, "no-such-sock"),
      bridgePowerShell: process.env.BLIP_TEST_PWSH,
      launch: async () => void launched++,
    });
    await assert.rejects(offline.getState(), /didn't respond|isn't running/);
    assert.equal(launched, 1);
    offline.close();
  } finally {
    await viaBridge.close();
    client.close();
  }
});

test("the Windows helper refuses connections without the token", { skip: skipHelper }, async () => {
  const { WindowsBridge } = await import("../src/blip/windows-bridge");
  const { createConnection } = await import("node:net");
  const bridge = new WindowsBridge(() => socket, process.env.BLIP_TEST_PWSH);
  assert.equal(await bridge.isListening(), true);
  const port = await (bridge as any).port();
  const reply = await new Promise<string>((done) => {
    const raw = createConnection({ host: "127.0.0.1", port });
    let got = "";
    raw.write("x".repeat(48));
    raw.on("data", (chunk) => (got += chunk.toString("hex")));
    raw.on("close", () => done(got));
    raw.on("error", () => done(got));
  });
  assert.equal(reply, "");
  bridge.stop();
});
