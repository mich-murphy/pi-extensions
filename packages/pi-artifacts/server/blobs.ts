import {
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  paginateListObjectsV2,
} from "@aws-sdk/client-s3";
import type { S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { StoredFile } from "./model.ts";

const UPLOAD_SECONDS = 900;
const DOWNLOAD_SECONDS = 300;
const SIGNED_HEADERS = ["content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"];

export type SignedUpload = {
  readonly path: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
};

export type Blobs = ReturnType<typeof openBlobs>;

export function openBlobs(client: S3Client, bucket: string) {
  const listPages = async (prefix: string) => {
    const pages: Array<ReadonlyArray<{ readonly key: string; readonly size: number }>> = [];

    for await (const { Contents = [] } of paginateListObjectsV2(
      { client },
      { Bucket: bucket, Prefix: prefix },
    )) {
      if (Contents.length > 0) {
        pages.push(Contents.map(({ Key = "", Size = -1 }) => ({ key: Key, size: Size })));
      }
    }

    return pages;
  };

  return {
    signUpload: async ({ bytes, key, path, sha256, type }: StoredFile): Promise<SignedUpload> => {
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentLength: bytes,
        ContentType: type,
        ChecksumSHA256: sha256,
        IfNoneMatch: "*",
      });
      const url = await getSignedUrl(client, command, {
        expiresIn: UPLOAD_SECONDS,
        signableHeaders: new Set(["host", ...SIGNED_HEADERS]),
        unhoistableHeaders: new Set(SIGNED_HEADERS),
      });

      return {
        path,
        url,
        headers: { "content-type": type, "if-none-match": "*", "x-amz-checksum-sha256": sha256 },
      };
    },

    signDownload: async (key: string): Promise<string> =>
      getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ResponseCacheControl: "no-store",
          ResponseContentDisposition: "attachment",
          ResponseContentType: "application/octet-stream",
        }),
        { expiresIn: DOWNLOAD_SECONDS },
      ),

    read: async (key: string, range?: string) => {
      const { Body, ContentLength, ContentRange } = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(range === undefined ? null : { Range: range }),
        }),
      );

      if (Body === undefined) {
        throw new Error("Storage returned no file.");
      }

      return { body: Body, length: ContentLength, range: ContentRange };
    },

    readSizes: async (prefix: string): Promise<ReadonlyMap<string, number>> => {
      const pages = await listPages(prefix);

      return new Map(pages.flat().map(({ key, size }) => [key, size]));
    },

    removeAll: async (prefix: string): Promise<void> => {
      const pages = await listPages(prefix);
      const results = await Promise.all(
        pages.map(async (page) =>
          client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: page.map(({ key }) => ({ Key: key })), Quiet: true },
            }),
          ),
        ),
      );

      if (results.some(({ Errors = [] }) => Errors.length > 0)) {
        throw new Error("Storage did not delete every file.");
      }
    },
  };
}
