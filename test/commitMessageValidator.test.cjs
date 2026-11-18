const test = require('node:test');
const assert = require('node:assert/strict');
const { CommitMessageValidator } = require('../out/services/commitMessageValidator');

test('CommitMessageValidator - Accepts valid Conventional Commit message', () => {
	const validator = new CommitMessageValidator();
	const result = validator.validate('feat(auth): implement token refresh flow');
	assert.equal(result.isValid, true);
	assert.equal(result.sanitized, 'feat(auth): implement token refresh flow');
});

test('CommitMessageValidator - Strips markdown code fences', () => {
	const validator = new CommitMessageValidator();
	const result = validator.validate('```\nfix(parser): resolve null pointer exception\n```');
	assert.equal(result.isValid, true);
	assert.equal(result.sanitized, 'fix(parser): resolve null pointer exception');
});

test('CommitMessageValidator - Strips conversational AI prefixes', () => {
	const validator = new CommitMessageValidator();
	const result = validator.validate('Here is the suggested commit message: docs: update readme with quickstart');
	assert.equal(result.isValid, true);
	assert.equal(result.sanitized, 'docs: update readme with quickstart');
});

test('CommitMessageValidator - Strips surrounding quotes and trailing periods', () => {
	const validator = new CommitMessageValidator();
	const result = validator.validate('"perf(cache): optimize memory usage by 40%."');
	assert.equal(result.isValid, true);
	assert.equal(result.sanitized, 'perf(cache): optimize memory usage by 40%');
});

test('CommitMessageValidator - Enforces 72 char limit during sanitization', () => {
	const validator = new CommitMessageValidator();
	const veryLongMessage = 'feat(analytics): ' + 'a'.repeat(100);
	const result = validator.validate(veryLongMessage);
	assert.equal(result.isValid, true);
	assert.ok(result.sanitized.length <= 72);
});

test('CommitMessageValidator - Rejects empty string', () => {
	const validator = new CommitMessageValidator();
	const result = validator.validate('   ');
	assert.equal(result.isValid, false);
	assert.match(result.reason || '', /empty/);
});

test('CommitMessageValidator - Accepts and preserves multi-line detailed body with bullet points', () => {
	const validator = new CommitMessageValidator();
	const multiLine = [
		'feat(sidebar): add stage all changes button',
		'',
		'Introduce convenient staging button in the repository card and Git tools.',
		'',
		'Key Changes:',
		'- src/services/gitService.ts: implement stageAll method',
		'- src/providers/sidebarWebviewProvider.ts: add Stage All button and event listener',
		'- src/commands/stageAllCommand.ts: register command with VS Code'
	].join('\n');

	const result = validator.validate(multiLine);
	assert.equal(result.isValid, true);
	assert.equal(result.subject, 'feat(sidebar): add stage all changes button');
	assert.ok(result.body);
	assert.ok(result.body.includes('Introduce convenient staging button'));
	assert.ok(result.body.includes('Key Changes:'));
	assert.ok(result.body.includes('- src/services/gitService.ts'));
	assert.equal(result.sanitized.startsWith('feat(sidebar): add stage all changes button'), true);
});
