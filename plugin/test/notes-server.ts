/**
 * Several notes, kept as a server keeps them: one name each, writes made against a
 * base, and everything still there at the next pass. Every node hangs off the root, a path in a folder being
 * one long name: the engine reads the same tree from it.
 *
 * `OneFileWire` accepts whatever it is given and forgets it, which is enough for a test of one pass. The
 * tests here are about what one pass leaves for the next, and about two notes wanting one name.
 */
import type { Change, Delta, Material } from '@syncserver/shared';

import type { CursorRejected } from '../src/api/client.js';
import { openBlob, sealBlob } from '../src/crypto/blob.js';
import { fromUtf8, utf8 } from '../src/crypto/bytes.js';
import { decryptName, dedupTag, unwrapContentKey } from '../src/crypto/scope.js';
import type { VaultWire } from '../src/engine/wire.js';
import type { VaultConstants } from './one-file-wire.js';
import { envelopesFor, rootRow, row } from './wire-shapes.js';

interface Node {
  path: string;
  /** `null` for a folder. */
  address: string | null;
  rev: number;
  /** Listed under a parent the listing does not have: a deleted folder's leftover (#432). */
  orphaned?: boolean;
}

export class NotesServer implements VaultWire {
  readonly nodes = new Map<string, Node>();
  private readonly blobs = new Map<string, { bytes: Uint8Array; contentKey?: Uint8Array }>();
  /** Writes refused once each, by node id — or by name for a node yet to be created: a backup under way, no network. */
  readonly refuseOnce = new Set<string>();
  /** `has_more`, so the probe is never quiet and every pass walks the tree as it is by then. */
  probe: Delta | CursorRejected = { changes: [], events: [], next_cursor: 'cursor', has_more: true };
  private readonly byTag = new Map<string, string>();
  private rev = 1;

  constructor(private readonly vault: VaultConstants) {}

  private maybeRefuse(what: string): void {
    if (this.refuseOnce.delete(what)) throw new Error('503 backup_in_progress');
  }

  /** The name is free, or the server says so: two live nodes never share one, in any letter case (docs/03). */
  private claim(path: string, by?: string): string {
    if ([...this.nodes].some(([id, n]) => id !== by && n.path.toLowerCase() === path.toLowerCase())) throw new Error(`409 name_taken: ${path}`);
    return path;
  }

  /** A note as another device, or a restore, leaves it. Answers with its address. */
  put(id: string, path: string, text: string): string {
    const s = sealBlob(utf8(text));
    this.blobs.set(s.sha256, { bytes: s.bytes, contentKey: s.contentKey });
    this.byTag.set(dedupTag(this.vault.kv, utf8(text)), s.sha256);
    this.nodes.set(id, { path, address: s.sha256, rev: ++this.rev });
    return s.sha256;
  }

  folder(id: string, path: string): void {
    this.nodes.set(id, { path, address: null, rev: ++this.rev });
  }

  /** Every note by its name, as another device would read them. */
  notes(): Record<string, string> {
    const read = (n: Node): string => {
      const b = this.blobs.get(n.address!)!;
      return fromUtf8(openBlob(b.contentKey!, b.bytes));
    };
    return Object.fromEntries([...this.nodes.values()].filter((n) => n.address).map((n) => [n.path, read(n)]).sort());
  }

  async listNodes(): Promise<{ nodes: Change[]; snapshot: string }> {
    const rows = [...this.nodes].map(([nodeId, n]) =>
      row({
        nodeId, parentId: n.orphaned ? 'a deleted folder' : this.vault.rootNodeId, name: n.path, key: this.vault.kv, scopeId: this.vault.scopeId, rev: n.rev,
        ...(n.address ? { content: { sha256: n.address, size: this.blobs.get(n.address)!.bytes.length } } : {}),
      }));
    return { nodes: [rootRow(this.vault.rootNodeId), ...rows], snapshot: 'cursor' };
  }

  async delta(): Promise<Delta | CursorRejected> {
    return this.probe;
  }

  async dedupLookup(_v: string, tags: string[]): Promise<Map<string, string>> {
    return new Map([...this.byTag].filter(([tag]) => tags.includes(tag)));
  }

  async putBlob(sealed: { sha256: string; bytes: Uint8Array }): Promise<{ sha256: string; size: number }> {
    this.blobs.set(sealed.sha256, { bytes: sealed.bytes });
    return { sha256: sealed.sha256, size: sealed.bytes.length };
  }

  async getBlob(address: string): Promise<Uint8Array | undefined> {
    return this.blobs.get(address)?.bytes;
  }

  async blobKeys(_v: string, addresses: string[]) {
    const offers = [...this.blobs].flatMap(([address, b]) =>
      b.contentKey ? [{ sha256: address, contentKey: b.contentKey, scopeId: this.vault.scopeId, key: this.vault.kv }] : []);
    return envelopesFor(offers, addresses);
  }

  private keep(body: Material): void {
    for (const t of body.dedup_tags ?? []) this.byTag.set(t.content_tag, t.sha256);
    for (const e of body.blob_envelopes ?? []) this.blobs.get(e.sha256)!.contentKey = unwrapContentKey(this.vault.kv, e.wrapped_key);
  }

  putContent: VaultWire['putContent'] = async (_v, nodeId, body) => {
    this.maybeRefuse(nodeId);
    const n = this.nodes.get(nodeId)!;
    if (body.base_sha256 !== n.address) return { conflict: 'base_mismatch', sha256: n.address, rev: n.rev };
    this.keep(body);
    n.address = body.sha256;
    n.rev = ++this.rev;
    return { rev: n.rev };
  };

  createNode: VaultWire['createNode'] = async (_v, body) => {
    const parent = this.nodes.get(body.parent_id);
    const path = this.claim((parent ? `${parent.path}/` : '') + decryptName(this.vault.kv, body.name_enc));
    this.maybeRefuse(path);
    this.keep(body);
    const id = `new-${++this.rev}`;
    this.nodes.set(id, { path, address: body.sha256!, rev: this.rev });
    return { node_id: id, rev: this.rev };
  };

  moveNode: VaultWire['moveNode'] = async (_v, nodeId, _rev, body) => {
    this.maybeRefuse(nodeId);
    const n = this.nodes.get(nodeId)!;
    const from = n.path;
    n.path = this.claim(decryptName(this.vault.kv, body.name_enc), nodeId);
    for (const child of this.nodes.values()) {
      if (child.path.startsWith(`${from}/`)) child.path = n.path + child.path.slice(from.length);
    }
    n.rev = ++this.rev;
    return { rev: n.rev };
  };

  async deleteNode(): Promise<never> {
    throw new Error('no test of these deletes a note from this device');
  }
}
