require('./mockVscode.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { MCPProvider } = require('../out/providers/MCPProvider');
const { PromptBuilder } = require('../out/services/promptBuilder');
const { GitService } = require('../out/services/gitService');

test('MCPProvider - Generates dynamic conventional commit from diff, never static mock', async () => {
	const provider = new MCPProvider();
	const mockDiff = [
		'diff --git a/src/commands/stageAllCommand.ts b/src/commands/stageAllCommand.ts',
		'new file mode 100644',
		'--- /dev/null',
		'+++ b/src/commands/stageAllCommand.ts',
		'@@ -0,0 +1,40 @@',
		'+import * as vscode from "vscode";',
		'+export function registerStageAllCommand() {',
		'+    // Stage all changes',
		'+}',
		'diff --git a/src/services/gitService.ts b/src/services/gitService.ts',
		'--- a/src/services/gitService.ts',
		'+++ b/src/services/gitService.ts',
		'@@ -95,6 +95,15 @@',
		'+    public async stageAll(workspacePath: string): Promise<void> {',
		'+        await execFileAsync("git", ["add", "-A"]);',
		'+    }'
	].join('\n');

	const response = await provider.generateCommitMessage({
		stagedDiff: mockDiff,
		prompt: 'generate commit',
		provider: 'mcp',
		model: 'mcp'
	});

	// Crucial check: Must NOT be the old static message
	assert.notEqual(response.message.subject, 'feat(mcp): external agent delegation enabled');
	assert.match(response.message.subject, /^(?:feat|fix|refactor|chore|style|test|docs)\([a-z0-9_-]+\):/i);
	assert.ok(response.message.body, 'Expected generated commit message to contain a detailed body');
	assert.ok(response.message.body.includes('stageAllCommand.ts'));
	assert.ok(response.message.body.includes('Key Changes:'));
});

test('MCPProvider - Accurately categorizes bug fix diff', () => {
	const provider = new MCPProvider();
	const fixDiff = [
		'diff --git a/src/utils/errors.ts b/src/utils/errors.ts',
		'--- a/src/utils/errors.ts',
		'+++ b/src/utils/errors.ts',
		'@@ -10,3 +10,5 @@',
		'+    // fix: resolve uncaught null pointer bug',
		'+    if (!param) return false;'
	].join('\n');

	const result = provider.analyzeDiffAndGenerate(fixDiff);
	assert.ok(result.subject.startsWith('fix('));
	assert.ok(result.body.includes('Key Changes:'));
});

test('PromptBuilder - buildCommitMessagePrompt requests detailed body and key changes', () => {
	const builder = new PromptBuilder();
	const result = builder.buildCommitMessagePrompt('diff --git a/test.ts b/test.ts\n+const x = 1;');

	assert.ok(result.prompt.includes('STRUCTURE FORMAT:'));
	assert.ok(result.prompt.includes('Key Changes:'));
	assert.ok(result.prompt.includes('detailed, accurate multi-line body'));
});

test('GitService - Exposes stageAll method', () => {
	const gitService = new GitService();
	assert.equal(typeof gitService.stageAll, 'function');
});
