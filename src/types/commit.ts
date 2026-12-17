import type { Provider } from './provider';

/** Requested commit message verbosity style. */
export type CommitMessageLength = 'short' | 'long';

/** A generated commit message with an optional explanatory body. */
export interface CommitMessage {
	readonly subject: string;
	readonly body?: string;
}

/** Input passed to an AI provider when commit or PR generation is invoked. */
export interface CommitRequest {
	readonly stagedDiff: string;
	readonly prompt: string;
	readonly provider: Provider;
	readonly model?: string;
	readonly maxTokens?: number;
	readonly cancellationToken?: unknown;
}

/** Normalized result returned by any AI provider implementation. */
export interface CommitResponse {
	readonly message: CommitMessage;
	readonly provider: Provider;
	readonly model: string;
}
