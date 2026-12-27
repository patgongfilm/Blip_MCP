/**
 * A stand-in for Blip's engine: a Unix socket that speaks the same DRPC + protobuf protocol
 * (GetState with long-poll, Dispatch) and simulates transfers. For tests only.
 */
import { statSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { basename } from "node:path";
import { FrameKind, FrameParser, encodeFrame } from "../src/blip/drpc";
import { decode, encode } from "../src/blip/schema";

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

  listen(path: string) {
    this.server = createServer((socket) => this.onConnection(socket));
    return new Promise<void>((done) => this.server!.listen(path, done));
  }

  close() {
    for (const wake of this.waiters.splice(0)) wake();
    return new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
  }
}
