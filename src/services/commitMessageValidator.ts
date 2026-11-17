import { MAX_COMMIT_MESSAGE_LENGTH } from '../utils/constants';

/** The outcome of validating a model-provided commit-message suggestion. */
export interface CommitMessageValidationResult {
	readonly isValid: boolean;
	readonly sanitized: string;
	readonly subject: string;
	readonly body?: string;
	readonly reason?: string;
}

/**
 * Sanitizes and validates model-provided commit message suggestions.
 * Strips code fences, markdown tags, quotes, explanations, and invalid characters,
 * enforcing a clean subject line (up to 72 characters) and preserving a detailed multi-line body.
 */
export class CommitMessageValidator {
	/**
	 * Sanitizes raw LLM response text into a clean commit message subject.
	 */
	public sanitize(rawMessage: string): string {
		const parsed = this.parseParts(rawMessage);
		return parsed.subject;
	}

	/**
	 * Parses raw LLM response into a clean subject line and an optional detailed body.
	 */
	public parseParts(rawMessage: string): { subject: string; body?: string } {
		if (!rawMessage || typeof rawMessage !== 'string') {
			return { subject: '' };
		}

		let text = rawMessage.trim();

		// 1. Remove code fences (e.g. ``` ... ``` or ```)
		text = text.replace(/```[\s\S]*?```/g, (match) => {
			return match.replace(/```[a-z]*\n?/gi, '').replace(/```/g, '');
		});
		text = text.replace(/```/g, '');

		// 2. Remove common introductory labels/prefixes from start of text
		text = text.replace(/^(?:(?:here\s+is\s+(?:the\s+)?)?(?:suggested\s+)?(?:commit\s+message|subject|commit|message)|here\s+is\s+the|suggested):\s*/i, '');

		// 3. Split into lines
		const rawLines = text.split(/\r?\n/);
		const nonBlankIndices: number[] = [];
		for (let i = 0; i < rawLines.length; i++) {
			if (rawLines[i].trim().length > 0) {
				nonBlankIndices.push(i);
			}
		}

		if (nonBlankIndices.length === 0) {
			return { subject: '' };
		}

		const firstLineIndex = nonBlankIndices[0];
		let subject = rawLines[firstLineIndex].trim();

		// Clean subject
		subject = subject.replace(/^(?:(?:here\s+is\s+(?:the\s+)?)?(?:suggested\s+)?(?:commit\s+message|subject|commit|message)|here\s+is\s+the|suggested):\s*/i, '');
		subject = subject.replace(/^(?:[-*+>]|\d+\.)\s*/, '');
		subject = subject.replace(/^["'`]|["'`]$/g, '').trim();
		subject = subject.replace(/[`*_~]/g, '');
		subject = subject.replace(/\.$/, '');
		// eslint-disable-next-line no-control-regex
		subject = subject.replace(/[\x00-\x1F\x7F]/g, '').trim();

		if (subject.length > MAX_COMMIT_MESSAGE_LENGTH) {
			subject = subject.slice(0, MAX_COMMIT_MESSAGE_LENGTH).trim();
		}

		// Extract body from remaining lines after the subject
		const remainingLines = rawLines.slice(firstLineIndex + 1);
		// Clean non-printable control characters while preserving newlines & whitespace
		const cleanedRemaining = remainingLines.map((line) => {
			// eslint-disable-next-line no-control-regex
			return line.replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
		});

		const bodyText = cleanedRemaining.join('\n').trim();

		return {
			subject,
			body: bodyText.length > 0 ? bodyText : undefined
		};
	}

	/**
	 * Validates a raw response according to Conventional Commit rules:
	 * 1. Non-empty subject line
	 * 2. Maximum 72 characters on subject line
	 * 3. Preserves structured, multi-line detailed body if present
	 */
	public validate(rawMessage: string): CommitMessageValidationResult {
		const { subject, body } = this.parseParts(rawMessage);

		if (!subject || subject.length === 0) {
			return {
				isValid: false,
				sanitized: '',
				subject: '',
				reason: 'The extracted commit message is empty.'
			};
		}

		if (subject.length > MAX_COMMIT_MESSAGE_LENGTH) {
			return {
				isValid: false,
				sanitized: subject,
				subject,
				reason: `The commit message subject exceeds maximum allowed length of ${MAX_COMMIT_MESSAGE_LENGTH} characters.`
			};
		}

		const fullMessage = body ? `${subject}\n\n${body}` : subject;

		return {
			isValid: true,
			sanitized: fullMessage,
			subject,
			body
		};
	}
}
