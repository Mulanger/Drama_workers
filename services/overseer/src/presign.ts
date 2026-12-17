import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export const PRESIGN_TTL_SECONDS = 60 * 60;

const JOB_RE = /^[A-Za-z0-9_-]{1,80}$/;
const NAME_RE = /^[a-z0-9._-]{1,80}$/;

export const STAGING_OBJECTS = [
  "clip-16x9.mp4",
  "clip-9x16.mp4",
  "thumbnail.jpg",
  "transcript.json",
] as const;

export type StagingName = (typeof STAGING_OBJECTS)[number];

export function stagingObjectKey(jobId: string, name: string): string {
  if (!JOB_RE.test(jobId)) throw new Error("invalid job id");
  if (!NAME_RE.test(name)) throw new Error("invalid object name");
  return `staging/${jobId}/${name}`;
}

export interface PresignInput {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  jobId: string;
}

export async function presignStagingPuts(
  input: PresignInput,
): Promise<Record<StagingName, string>> {
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${input.accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
    },
  });
  const pairs = await Promise.all(
    STAGING_OBJECTS.map(async (name) => {
      const command = new PutObjectCommand({
        Bucket: input.bucket,
        Key: stagingObjectKey(input.jobId, name),
      });
      const url = await getSignedUrl(client, command, { expiresIn: PRESIGN_TTL_SECONDS });
      return [name, url] as const;
    }),
  );
  return Object.fromEntries(pairs) as Record<StagingName, string>;
}

export function uploadUrlsFromStaging(urls: Record<StagingName, string>): {
  mp4_16x9: string;
  mp4_9x16: string;
  thumbnail: string;
  transcript: string;
} {
  return {
    mp4_16x9: urls["clip-16x9.mp4"],
    mp4_9x16: urls["clip-9x16.mp4"],
    thumbnail: urls["thumbnail.jpg"],
    transcript: urls["transcript.json"],
  };
}
