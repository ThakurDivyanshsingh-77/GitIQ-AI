import type { CommitMessageLength } from '../types/commit';
import { CONVENTIONAL_COMMIT_TYPES, MAX_COMMIT_MESSAGE_LENGTH, MAX_DIFF_CHARACTERS } from '../utils/constants';

/** Result object returned by PromptBuilder containing the constructed prompt and truncation metadata. */
export interface PromptBuildResult {
	readonly prompt: string;
	readonly isTruncated: boolean;
	readonly originalLength: number;
	readonly truncatedLength: number;
}

/**
 * Builds deterministic prompt text from staged diffs and commit histories with context truncation protection.
 */
export class PromptBuilder {
	/** Formats a staged Git diff into a conventional commit-generation prompt payload. */
	public buildCommitMessagePrompt(stagedDiff: string, length: CommitMessageLength = 'long'): PromptBuildResult {
		const normalizedDiff = this.normalizeDiff(stagedDiff);
		const { truncatedContent, isTruncated } = this.truncateDiff(normalizedDiff);

		const prompt =
			length === 'short'
				? [
						'You are an expert Git commit message generator.',
						'Analyze the staged Git diff and generate ONE concise, single-line Conventional Commit subject.',
						'',
						'STRUCTURE FORMAT:',
						'<type>(<scope>): <concise imperative summary of changes>',
						'',
						'CRITICAL RULES:',
						`1. Output ONLY ONE single line starting with one of: ${CONVENTIONAL_COMMIT_TYPES.join(', ')}.`,
						`2. Keep the subject line in the imperative mood, concise (maximum ${MAX_COMMIT_MESSAGE_LENGTH} characters), and without a trailing period.`,
						'3. Do NOT include any body paragraphs, bullet points, or second line.',
						'4. Do NOT include markdown code fences (```) or conversational preamble.',
						'',
						'--- STAGED GIT DIFF ---',
						truncatedContent,
						'--- END STAGED GIT DIFF ---'
					].join('\n')
				: [
						'You are an expert Git commit message generator.',
						'Analyze the staged Git diff and generate a comprehensive, professional Conventional Commit message with both a clear subject and a detailed body.',
						'',
						'STRUCTURE FORMAT:',
						'<type>(<scope>): <concise imperative summary of changes>',
						'',
						'<Comprehensive summary paragraph explaining the motivation, context, and what this change accomplishes.>',
						'',
						'Key Changes:',
						'- <file/component>: <specific detailed bullet point explaining what was added, updated, or removed>',
						'- <file/component>: <specific detailed bullet point explaining what was added, updated, or removed>',
						'',
						'CRITICAL RULES:',
						`1. Line 1 MUST be a valid Conventional Commit subject starting with one of: ${CONVENTIONAL_COMMIT_TYPES.join(', ')}.`,
						`2. The subject line must be in the imperative mood, concise (maximum ${MAX_COMMIT_MESSAGE_LENGTH} characters), and without a trailing period.`,
						'3. Line 2 MUST be completely blank.',
						'4. Line 3 onwards MUST provide a detailed, accurate multi-line body detailing the changes, context, and bullet points of key modifications based on the actual diff provided.',
						'5. Do NOT include markdown code fences (```) around the entire output.',
						'6. Do NOT include conversational preamble like "Here is the commit message". Output ONLY the commit message itself.',
						'',
						'--- STAGED GIT DIFF ---',
						truncatedContent,
						'--- END STAGED GIT DIFF ---'
					].join('\n');

		return {
			prompt,
			isTruncated,
			originalLength: normalizedDiff.length,
			truncatedLength: truncatedContent.length
		};
	}

	/** Formats a git show output into an AI prompt payload requesting a commit explanation. */
	public buildCommitExplainPrompt(commitOutput: string): PromptBuildResult {
		const normalizedDiff = this.normalizeDiff(commitOutput);
		const { truncatedContent, isTruncated } = this.truncateDiff(normalizedDiff);

		const prompt = [
			'Explain this Git commit in plain English.',
			'Describe:',
			'- purpose',
			'- affected files',
			'- major code changes',
			'- possible impact',
			'Return concise developer-friendly explanation.',
			'',
			'--- GIT COMMIT SHOW ---',
			truncatedContent,
			'--- END GIT COMMIT SHOW ---'
		].join('\n');

		return {
			prompt,
			isTruncated,
			originalLength: normalizedDiff.length,
			truncatedLength: truncatedContent.length
		};
	}

	/** Formats commit history + branch diff into a structured pull request generation prompt. */
	public buildPullRequestPrompt(commits: string, branchDiff: string, currentBranch: string, defaultBranch: string): PromptBuildResult {
		const normalizedDiff = this.normalizeDiff(branchDiff);
		const { truncatedContent, isTruncated } = this.truncateDiff(normalizedDiff);

		const prompt = [
			'You are an expert Pull Request writer.',
			'Generate a complete, professional Pull Request document based on the commit history and branch diff provided.',
			'',
			'CRITICAL FORMATTING & COMPLETENESS RULES:',
			'1. Use Markdown formatting.',
			'2. Include these sections in this exact order with these exact headings:',
			'   - # Pull Request',
			'   - ## Title (MUST start with a valid conventional commit prefix: feat, fix, docs, style, refactor, perf, test, build, ci, chore, or revert)',
			'   - ## Summary (a concise 2-5 sentence overview)',
			'   - ## Detailed Description (comprehensive multi-paragraph explanation of changes)',
			'   - ## Files Changed (bulleted list of modified files)',
			'   - ## Testing Performed (bulleted list of testing steps)',
			'   - ## Breaking Changes (list or "None")',
			'   - ## Checklist (markdown checklist items with [x])',
			'   - ## Known Limitations (list or "None")',
			'3. Separate sections with --- (horizontal rule).',
			'4. ALWAYS complete every section and sentence. NEVER output incomplete text, placeholders, or end mid-sentence.',
			'5. The PR Title should be a single line, maximum 72 characters, starting with conventional commit type (e.g., "feat: add user authentication").',
			'',
			`Branch: ${currentBranch} → ${defaultBranch}`,
			'',
			'--- COMMIT HISTORY ---',
			commits || '(No commits found)',
			'--- END COMMIT HISTORY ---',
			'',
			'--- BRANCH DIFF ---',
			truncatedContent,
			'--- END BRANCH DIFF ---'
		].join('\n');

		return {
			prompt,
			isTruncated,
			originalLength: normalizedDiff.length,
			truncatedLength: truncatedContent.length
		};
	}

	/** Normalizes line endings while preserving semantic diff content. */
	private normalizeDiff(stagedDiff: string): string {
		return stagedDiff.replace(/\r\n/g, '\n').trim();
	}

	/** Safely truncates diff content if it exceeds the MAX_DIFF_CHARACTERS threshold (~70k chars). */
	private truncateDiff(diff: string): { truncatedContent: string; isTruncated: boolean } {
		if (diff.length <= MAX_DIFF_CHARACTERS) {
			return {
				truncatedContent: diff,
				isTruncated: false
			};
		}

		const sliced = diff.slice(0, MAX_DIFF_CHARACTERS);
		const lastNewline = sliced.lastIndexOf('\n');
		const cleanCut = lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced;

		const truncatedContent = `${cleanCut}\n\n[... Remaining diff truncated to fit safe AI model context limits ...]`;

		return {
			truncatedContent,
			isTruncated: true
		};
	}
}
