import {
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    S3Client,
    type S3ClientConfig,
} from "@aws-sdk/client-s3";

import { Readable } from "node:stream";
import {
    type EnvSource,
    readEnv
} from "../../utils/env.ts";

import { assertServiceConfig } from "../service-config.ts";
import {
    normalizeStorageKey,
    type StorageObjectHead,
    StorageObjectNotFoundError,
    type StorageService,
} from "./types.ts"


export type S3StorageClient = Pick<S3Client, "send">;

type CreateS3StorageService = {
    bucketName?: string;
    client?: S3StorageClient;
    env?: EnvSource;
};

function isS3NotFoundError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }

    const metadata = (error as { $metadata?: { httpStatusCode?: number } })
    .$metadata;
    const code = (error as { Code?:string }).Code;

    return (
        error.name === "NotFound" ||
        error.name === "NoSuchKey" ||
        code === "NoSuchKey" ||
        metadata?.httpStatusCode === 404
    );
}

function isPreconditionFailedError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }

    const metadata = (
        error as { $metadata?: { httpStatusCode?: number } }
    ).$metadata;
    const code = (error as {Code?:string}).Code;
    return (
        error.name === "PreconditionFailed" ||
        code === "PreconditionFailed" ||
        metadata?.httpStatusCode === 412
    );
}

function toWebReadableStream(body: unknown): ReadableStream<Uint8Array> {
    if (
        body &&
        typeof body === "object" &&
        "transformToWebStream" in body &&
        typeof (body as {transformToWebStream: unknown})
            .transformToWebStream === "function"
    ) {
        return (
            body as {transformToWebStream: () => ReadableStream<Uint8Array>}
        ).transformToWebStream();
    }

    if (body instanceof Readable) {
        return Readable.toWeb(body) as ReadableStream<Uint8Array>;
    }

    if (body instanceof ReadableStream) {
        return body as ReadableStream<Uint8Array>;
    }

    throw new Error("S3 GetObject response did not include a readable body.")
}

function buildS3Client(env: EnvSource): S3Client {
    const region = readEnv(env, "AWS_REGION")!;
    const endpoint = readEnv(env, "AWS_S3_ENDPOINT");
    const accessKeyId = readEnv(env, "AWS_ACCESS_KEY_ID");
    const secretAccessKey = readEnv(env, "AWS_SECRET_ACCESS_KEY");
    const sessionToken = readEnv(env, "AWS_SESSION_TOKEN");
    const forcePathStyle = readEnv(env, "AWS_S3_FORCE_PATH_STYLE") === "true";

    if (endpoint && env.NODE_ENV === "production" && !endpoint.startsWith("https://")) {
        throw new Error("AWS_S3_ENDPOINT must use https:// in production.");
    }

    const config: S3ClientConfig = {
        region,
        ...(endpoint ? {endpoint, forcePathStyle} : {}),
        ...(accessKeyId && secretAccessKey ? {
            credentials: {
                accessKeyId,
                secretAccessKey,
                ...(sessionToken ? {sessionToken} : {})
            }
        }: {})
            
    };

    return new S3Client(config);
}

export function CreateS3StorageService({
    bucketName,
    client,
    env = process.env
}: CreateS3StorageService = {}): StorageService {
    if (!bucketName || !client) {
        assertServiceConfig(
            "storage",
            bucketName ? ["AWS_REGION"] : ["AWS_REGION", "AWS_S3_BUCKET"],
            env
        );
    }

    const resolvedBucket = bucketName ?? readEnv(env, "AWS_S3_BUCKET")!;
    const endpoint = readEnv(env, "AWS_S3_ENDPOINT");
    const isInsecureLocalEndpoint = 
        typeof endpoint === "string" && endpoint.startsWith("http://");
    const s3 = client ?? buildS3Client(env);

    async function fetchObject(key: string) {
        const normalizedKey = normalizeStorageKey(key);

        try {
            const response = await s3.send(
                new GetObjectCommand({
                    Bucket: resolvedBucket,
                    Key: normalizedKey,
                }),
            );

            if (!response.Body) {
                throw new StorageObjectNotFoundError(normalizedKey);
            }

            return { normalizedKey, response };
        } catch (error) {
            if (isS3NotFoundError(error)) {
                throw new StorageObjectNotFoundError(normalizedKey);
            }

            throw error;
        }
    }

    async function headObject(key: string): Promise<StorageObjectHead> {
        const normalizedKey = normalizeStorageKey(key);

        try {
            const response = await s3.send(
                new HeadObjectCommand({
                    Bucket: resolvedBucket,
                    Key: normalizedKey
                })
            );

            return {
                bucketName: resolvedBucket,
                contentLength: response.ContentLength,
                contentType: response.ContentType,
                etag: response.ETag,
                exists: true,
                key: normalizedKey
            };
        } catch (error) {
            if (isS3NotFoundError(error)) {
                return {
                    bucketName: resolvedBucket,
                    exists: false,
                    key: normalizedKey
                };
            }
            throw error
        }
    }

    
    return {
        async deleteObject(key) {
            await s3.send(
                new DeleteObjectCommand({
                    Bucket: resolvedBucket,
                    Key: normalizeStorageKey(key),
                })
            );
        },

        async getObject(key) {
            const {
                normalizedKey, response
            } =  await fetchObject(key);
            const body = await response.Body!.transformToByteArray();

            return {
                body,
                bucketName: resolvedBucket,
                contentLength: body.byteLength,
                contentType: response.ContentType,
                etag: response.ETag,
                key: normalizedKey
            };
        },

        async getObjectStream(key) {
            const {
                normalizedKey, response
            } = await fetchObject(key);

            return {
                bucketName: resolvedBucket,
                contentLength: response.ContentLength,
                contentType: response.ContentType,
                key: normalizedKey,
                stream: toWebReadableStream(response.Body)
            };
        },

        headObject,

        async putObject(input) {
            const normalizedKey = normalizeStorageKey(input.key);

            try {
                await s3.send(
                    new PutObjectCommand({
                        Body: input.body,
                        Bucket: resolvedBucket,
                        ContentType: input.contentType,
                        Key: normalizedKey,
                        ...(input.keepExisting ? {IfNoneMatch: "*"}: {}),
                        ...(!isInsecureLocalEndpoint ? { ServerSideEncryption: "AES256" }: {}),
                    }),
                )
            } catch (error) {
                if (!input.keepExisting || !isPreconditionFailedError(error)) {
                    throw error;
                }
            }

            return  {
                bucketName: resolvedBucket,
                key: normalizedKey,
            };
        }

    };
    
}