import { statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MANIFEST_FILE, type ReleaseManifest } from "../contract/release.ts";

/**
 * Where the control plane keeps the `sand` programs that it gives to the engineers.
 * The layout is `<version>/manifest.json` and `<version>/<file>` (see scripts/build-release.ts).
 */
export interface ReleaseStore {
  /** The manifest of one version. Null: the store does not have that version. */
  manifest(version: string): Promise<ReleaseManifest | null>;
  /** The bytes of one file of one version. Null: the store does not have the file. */
  open(version: string, file: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
}

function parse(text: string): ReleaseManifest {
  return JSON.parse(text) as ReleaseManifest;
}

/** A folder on the disk. For tests and for a service on one computer. */
export class DirReleases implements ReleaseStore {
  constructor(private readonly root: string) {}

  async manifest(version: string): Promise<ReleaseManifest | null> {
    const file = Bun.file(join(this.root, version, MANIFEST_FILE));
    return (await file.exists()) ? parse(await file.text()) : null;
  }

  async open(version: string, name: string) {
    const path = join(this.root, version, name);
    const file = Bun.file(path);
    if (!(await file.exists())) return null;
    return { body: file.stream() as ReadableStream<Uint8Array>, size: statSync(path).size };
  }
}

/**
 * A container in Azure Blob Storage. The managed identity of the service signs in:
 * the container has no public access and the account has no keys.
 */
export class BlobReleases implements ReleaseStore {
  private container: import("@azure/storage-blob").ContainerClient | undefined;
  /** A release does not change after the upload, thus the service reads each manifest one time. */
  private readonly manifests = new Map<string, ReleaseManifest>();

  constructor(private readonly options: { account: string; container: string }) {}

  private async client() {
    if (this.container) return this.container;
    // The imports are here, thus a service with no release store does not load the Azure SDK.
    const { BlobServiceClient } = await import("@azure/storage-blob");
    const { DefaultAzureCredential } = await import("@azure/identity");
    const url = `https://${this.options.account}.blob.core.windows.net`;
    return (this.container = new BlobServiceClient(url, new DefaultAzureCredential()).getContainerClient(
      this.options.container,
    ));
  }

  private async download(path: string) {
    try {
      return await (await this.client()).getBlobClient(path).download();
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null;
      throw error;
    }
  }

  async manifest(version: string): Promise<ReleaseManifest | null> {
    const known = this.manifests.get(version);
    if (known) return known;
    const answer = await this.download(`${version}/${MANIFEST_FILE}`);
    if (!answer?.readableStreamBody) return null;
    const manifest = parse(await new Response(Readable.toWeb(answer.readableStreamBody as Readable) as ReadableStream).text());
    this.manifests.set(version, manifest);
    return manifest;
  }

  async open(version: string, file: string) {
    const answer = await this.download(`${version}/${file}`);
    if (!answer?.readableStreamBody) return null;
    return {
      body: Readable.toWeb(answer.readableStreamBody as Readable) as ReadableStream<Uint8Array>,
      size: answer.contentLength ?? 0,
    };
  }
}
