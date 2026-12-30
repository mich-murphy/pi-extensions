import { Schema } from "effect";

export const RETRY_WAIT_CHANNEL = "retry-wait";

export const RETRY_WAIT_NOTICE = Schema.Struct({ waiting: Schema.Boolean });

export type RetryWaitNotice = typeof RETRY_WAIT_NOTICE.Type;
