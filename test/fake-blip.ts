/**
 * A stand-in for Blip's engine: a Unix socket that speaks the same DRPC + protobuf protocol
 * (GetState with long-poll, Dispatch) and simulates transfers. For tests only.
 *
 * On Windows, Node can't listen on a Unix socket file (its "path" servers are named pipes), so
 * the fake listens on a loopback TCP port and a PowerShell helper owns the socket file, relaying
 * each connection to that port. It is the mirror image of src/blip/windows-bridge.ts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FrameKind, FrameParser, encodeFrame } from "../src/blip/drpc";
import { decode, encode } from "../src/blip/schema";

/** Written for Windows PowerShell 5.1 (.NET Framework 4.x, C# 5): no newer syntax. */
const LISTENER_SCRIPT = String.raw`param([string]$SocketPath, [int]$Port, [int]$ParentPid)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace FakeBlipListener
{
    public class UnixEndPoint : EndPoint
    {
        private readonly byte[] path;
        public UnixEndPoint(string socketPath) { path = Encoding.UTF8.GetBytes(socketPath); }
        public override AddressFamily AddressFamily { get { return AddressFamily.Unix; } }
        public override SocketAddress Serialize()
        {
            SocketAddress address = new SocketAddress(AddressFamily.Unix, 2 + path.Length + 1);
            for (int i = 0; i < path.Length; i++) address[2 + i] = path[i];
            address[2 + path.Length] = 0;
            return address;
        }
        public override EndPoint Create(SocketAddress address) { return this; }
    }

    /** An accepted connection, held as a raw handle: Socket.Accept crashes on Unix sockets in .NET Framework. */
    public class Peer
    {
        [DllImport("ws2_32.dll")] private static extern int recv(IntPtr s, byte[] buf, int len, int flags);
        [DllImport("ws2_32.dll")] private static extern int send(IntPtr s, byte[] buf, int len, int flags);
        [DllImport("ws2_32.dll")] private static extern int closesocket(IntPtr s);

        private readonly IntPtr handle;
        private readonly object gate = new object();
        private bool closed;
        public Peer(IntPtr socket) { handle = socket; }

        public int Receive(byte[] buffer) { return recv(handle, buffer, buffer.Length, 0); }

        public bool Send(byte[] buffer, int count)
        {
            byte[] rest = buffer;
            int left = count;
            while (left > 0)
            {
                int sent = send(handle, rest, left, 0);
                if (sent <= 0) return false;
                left -= sent;
                if (left > 0)
                {
                    byte[] next = new byte[left];
                    Buffer.BlockCopy(rest, sent, next, 0, left);
                    rest = next;
                }
            }
            return true;
        }

        public void Close()
        {
            lock (gate)
            {
                if (closed) return;
                closed = true;
                closesocket(handle);
            }
        }
    }

    public static class Program
    {
        [DllImport("ws2_32.dll")] private static extern IntPtr accept(IntPtr s, IntPtr addr, IntPtr addrlen);

        public static void Run(string path, int port, int parentPid)
        {
            if (Encoding.UTF8.GetByteCount(path) > 107) throw new Exception("socket path too long");
            Thread watcher = new Thread(delegate()
            {
                try { Process.GetProcessById(parentPid).WaitForExit(); } catch (Exception) { }
                Environment.Exit(0);
            });
            watcher.IsBackground = true;
            watcher.Start();

            Socket listener = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
            listener.Bind(new UnixEndPoint(path));
            listener.Listen(32);
            Console.Out.WriteLine("READY");
            Console.Out.Flush();
            while (true)
            {
                IntPtr accepted = accept(listener.Handle, IntPtr.Zero, IntPtr.Zero);
                if (accepted == new IntPtr(-1)) throw new Exception("accept failed");
                Peer client = new Peer(accepted);
                Thread worker = new Thread(delegate() { Serve(client, port); });
                worker.IsBackground = true;
                worker.Start();
            }
        }

        private static void Serve(Peer client, int port)
        {
            Socket tcp = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
            try
            {
                tcp.NoDelay = true;
                tcp.Connect(new IPEndPoint(IPAddress.Loopback, port));
            }
            catch (Exception)
            {
                client.Close();
                return;
            }
            Thread up = new Thread(delegate()
            {
                try
                {
                    byte[] buffer = new byte[65536];
                    while (true)
                    {
                        int read = client.Receive(buffer);
                        if (read <= 0) break;
                        int sent = 0;
                        while (sent < read) sent += tcp.Send(buffer, sent, read - sent, SocketFlags.None);
                    }
                }
                catch (Exception) { }
                client.Close();
                try { tcp.Close(); } catch (Exception) { }
            });
            up.IsBackground = true;
            up.Start();

            try
            {
                byte[] down = new byte[65536];
                while (true)
                {
                    int read = tcp.Receive(down, 0, down.Length, SocketFlags.None);
                    if (read <= 0) break;
                    if (!client.Send(down, read)) break;
                }
            }
            catch (Exception) { }
            client.Close();
            try { tcp.Close(); } catch (Exception) { }
        }
    }
}
'@
[FakeBlipListener.Program]::Run($SocketPath, $Port, $ParentPid)
`;

const ME = "user-me";
const now = () => ({ seconds: String(Math.floor(Date.now() / 1000)), nanos: 0 });

export class FakeBlip {
  id = 1;
  events: { name: string; payload: Record<string, any> }[] = [];
  state: Record<string, any> = {
    version: 1,
    auth: { user_id: ME, email: "me@example.com", device_id: "dev-mac" },
    config: { auto_accept_disabled: false, limit_upload_mbps: 0, limit_download_mbps: 0 },
    launch_time: { seconds: String(Math.floor(Date.now() / 1000) - 3600), nanos: 0 },
    users: {
      discovered: {
        [ME]: {
          user_id: ME,
          email: "me@example.com",
          name: "Me",
          is_self: true,
          devices: {
            "dev-mac": { device_id: "dev-mac", name: "Studio Mac", kind: 5, is_self: true, reach: { is_online: true } },
            "dev-phone": { device_id: "dev-phone", name: "My Phone", kind: 2, reach: { is_online: true } },
            "dev-laptop": { device_id: "dev-laptop", name: "Old Laptop", kind: 4, reach: { is_online: false } },
          },
        },
        "user-ana": {
          user_id: "user-ana",
          email: "ana@example.com",
          name: "Ana Client",
          is_contact: true,
          devices: { a1: { device_id: "a1", name: "Ana's Mac", kind: 4, reach: { is_online: true } } },
        },
      },
      contacts: { "user-ana": true },
      recent_interactions: [],
    },
    transfers: {
      "INCOMING-1": {
        transfer_id: "INCOMING-1",
        peer_id: { user_id: "user-ana", device_id: "a1" },
        direction: 1,
        status: 3,
        archive_stub: { items: { "notes.pdf": { file: { size: "2048" } } } },
        updated_at: now(),
      },
    },
    searches: {},
  };
  private server?: Server;
  private waiters: (() => void)[] = [];
  /** Milliseconds between the simulated steps of a transfer. */
  stepMs = 30;

  private bump() {
    this.id++;
    for (const wake of this.waiters.splice(0)) wake();
  }

  private later(fn: () => void, steps = 1) {
    setTimeout(() => {
      fn();
      this.bump();
    }, this.stepMs * steps).unref();
  }

  private apply(name: string, p: Record<string, any>) {
    const transfers = this.state.transfers;
    const t = transfers[p.transfer_id];
    const touch = () => t && (t.updated_at = now());
    switch (name) {
      case "event.TransferCreateRequested":
        transfers[p.transfer_id] = {
          transfer_id: p.transfer_id,
          peer_id: p.peer_id,
          direction: 2,
          status: 1,
          archive_stub: { items: {}, disk_locations: {} },
          updated_at: now(),
        };
        break;
      case "event.TransferAddContentRequested":
        for (const location of p.locations) {
          const stat = statSync(location);
          t.archive_stub.items[basename(location)] = stat.isDirectory()
            ? { folder_stub: { size: "0", children: "0" } }
            : { file: { size: String(stat.size) } };
          t.archive_stub.disk_locations[basename(location)] = location;
        }
        break;
      case "event.TransferInviteRequested":
        if (Object.keys(t.archive_stub.items).some((item) => item.startsWith("unreadable"))) {
          t.status = 9;
          t.local_err = { code: 201, msg: "Blip can't read unreadable.bin", fatal: true };
          break;
        }
        t.status = 3;
        this.later(() => (t.status === 3 ? ((t.status = 5), (t.stats = { kbps: 80000 })) : 0), 2);
        this.later(() => {
          if (t.status !== 5) return;
          t.status = 8;
          t.progress = String(
            Object.values<any>(t.archive_stub.items).reduce((sum, item) => sum + Number(item.file?.size ?? 0), 0),
          );
        }, 5);
        break;
      case "event.TransferDismiss":
        if (t) t.is_dismissed = true;
        break;
      case "event.TransferAcceptanceRequested":
        t.status = 5;
        t.destination_location = p.save_path;
        this.later(() => (t.status = 8), 2);
        break;
      case "event.TransferDeclineRequested":
        t.status = 9;
        t.local_err = { code: 401 };
        break;
      case "event.TransferPauseRequested":
        t.status = 6;
        t.is_resumable = true;
        break;
      case "event.TransferResume":
        t.status = 5;
        break;
      case "event.TransferCancellationRequested":
        t.status = 9;
        t.local_err = { code: 400 };
        break;
      case "event.TransferRemoveRequested":
        delete transfers[p.transfer_id];
        break;
      case "event.TransferSetAutoAccept":
        this.state.config.auto_accept_disabled = !p.auto_accept;
        break;
      case "event.TransferSetAutoSaveToMediaLibrary":
        this.state.config.auto_save_media_to_library = p.auto_save;
        break;
      case "event.TransferSetCustomDefaultSavePath":
        this.state.config.custom_default_save_path = p.path;
        break;
      case "event.TransferSetSpeedLimits":
        this.state.config.limit_upload_mbps = p.upload_mbps;
        this.state.config.limit_download_mbps = p.download_mbps;
        break;
      case "event.Search":
        this.state.searches[p.id] = { query: p.query, fetch_status: 1 };
        this.later(() => {
          const hit = "bo@example.com".includes(p.query.toLowerCase()) || "bo stranger".includes(p.query.toLowerCase());
          if (hit) {
            this.state.users.discovered["user-bo"] = { user_id: "user-bo", email: "bo@example.com", name: "Bo Stranger" };
          }
          this.state.searches[p.id] = {
            query: p.query,
            fetch_status: 3,
            server_results: hit ? [{ user_id: "user-bo" }] : [],
          };
        });
        break;
      case "event.AbandonSearch":
        delete this.state.searches[p.id];
        break;
      default:
        throw new Error(`unknown event ${name}`);
    }
    touch();
  }

  private async handle(method: string, request: Buffer): Promise<Uint8Array> {
    if (method === "/rpc.Service/GetState") {
      const { last_rcvd } = decode<{ last_rcvd: string }>("rpc.StateRequest", request);
      if (last_rcvd !== "0" && last_rcvd === String(this.id)) {
        await new Promise<void>((wake) => this.waiters.push(wake));
      }
      return encode("rpc.BinaryStateResponse", { id: String(this.id), state: encode("frontend.State", this.state) });
    }
    if (method === "/rpc.Service/Dispatch") {
      const { event } = decode<{ event: Buffer }>("rpc.DispatchRequest", request);
      const any = decode<{ type_url: string; value: Buffer }>("google.protobuf.Any", event);
      const name = any.type_url.replace("type.googleapis.com/", "");
      const payload = decode<Record<string, any>>(name, any.value);
      this.events.push({ name, payload });
      this.apply(name, payload);
      this.bump();
      return encode("google.protobuf.Empty", {});
    }
    throw new Error("unknown rpc");
  }

  private onConnection(socket: Socket) {
    const parser = new FrameParser();
    let method = "";
    const chunks: Buffer[] = [];
    socket.on("error", () => {});
    socket.on("data", (data: Buffer) => {
      for (const frame of parser.push(data)) {
        if (frame.kind === FrameKind.Invoke) method = frame.data.toString("utf8");
        else if (frame.kind === FrameKind.Message) chunks.push(Buffer.from(frame.data));
        else if (frame.kind === FrameKind.CloseSend) {
          this.handle(method, Buffer.concat(chunks)).then(
            (response) => {
              if (socket.destroyed) return;
              socket.write(encodeFrame(FrameKind.Message, 1, 1, Buffer.from(response)));
              socket.end(encodeFrame(FrameKind.CloseSend, 1, 2, Buffer.alloc(0)));
            },
            (error: Error) => {
              const data = Buffer.concat([Buffer.alloc(8), Buffer.from(error.message)]);
              socket.end(encodeFrame(FrameKind.Error, 1, 1, data));
            },
          );
        }
      }
    });
  }

  private listener?: ChildProcess;
  private socketPath?: string;

  async listen(path: string) {
    const server = createServer((socket) => this.onConnection(socket));
    this.server = server;
    if (process.platform !== "win32") {
      await new Promise<void>((done, failed) => {
        server.once("error", failed);
        server.listen(path, done);
      });
      return;
    }
    await new Promise<void>((done, failed) => {
      server.once("error", failed);
      server.listen(0, "127.0.0.1", done);
    });
    await this.startWindowsListener(path, (server.address() as AddressInfo).port);
  }

  /** Windows only: PowerShell owns the socket file and relays it to the fake's TCP port. */
  private startWindowsListener(path: string, port: number) {
    const dir = join(tmpdir(), "blip-mcp");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-blip-listener.ps1");
    writeFileSync(script, LISTENER_SCRIPT, "utf8");
    const powershell = process.env.BLIP_TEST_PWSH || "powershell.exe";
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script];
    const child = spawn(powershell, [...args, "-SocketPath", path, "-Port", String(port), "-ParentPid", String(process.pid)], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.listener = child;
    this.socketPath = path;
    return new Promise<void>((done, failed) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill();
        failed(new Error("The fake Blip's Windows listener didn't start in time."));
      }, 30000);
      child.stdout!.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("READY")) {
          clearTimeout(timer);
          done();
        }
      });
      child.stderr!.on("data", (chunk: Buffer) => (err = (err + chunk.toString("utf8")).slice(-2000)));
      child.on("error", (error) => {
        clearTimeout(timer);
        failed(error);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        failed(new Error(`The fake Blip's Windows listener stopped: ${err.trim() || `exit code ${code}`}`));
      });
    });
  }

  async close() {
    for (const wake of this.waiters.splice(0)) wake();
    if (this.listener) {
      const child = this.listener;
      this.listener = undefined;
      await new Promise<void>((done) => {
        child.once("exit", () => done());
        if (!child.kill()) done();
      });
      // Node can't stat a Windows socket file, so removing it may fail; the temp folder is disposable.
      try {
        if (this.socketPath) rmSync(this.socketPath, { force: true });
      } catch {
        // Left behind in the temp folder.
      }
    }
    const server = this.server;
    if (!server) return;
    // Connections relayed by the Windows listener may still be open.
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
  }
}
