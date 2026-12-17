const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const vscode = require('./mockVscode.cjs');
const { GitService } = require('../out/services/gitService.js');
const { PromptBuilder } = require('../out/services/promptBuilder.js');
const { CommitMessageService } = require('../out/services/commitMessageService.js');
const { CommitMessageValidator } = require('../out/services/commitMessageValidator.js');
const { GitFileRefProvider } = require('../out/providers/gitFileRefProvider.js');
const { SidebarWebviewProvider } = require('../out/providers/sidebarWebviewProvider.js');

test('SidebarWebviewProvider - Generated HTML script has zero syntax errors and includes all Source Control & GitIQ elements', () => {
	let html = '';
	const mockWebviewView = {
		description: undefined,
		webview: {
			options: {},
			set html(val) {
				html = val;
			},
			get html() {
				return html;
			},
			onDidReceiveMessage: () => ({ dispose: () => {} }),
			postMessage: async () => true
		}
	};

	const provider = new SidebarWebviewProvider({ fsPath: '/ext' });
	provider.resolveWebviewView(mockWebviewView);

	// 1. Validate webview <script> compiles cleanly with zero SyntaxErrors
	const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
	assert.ok(scriptMatch && scriptMatch[1], 'Webview HTML should contain inline script');
	assert.doesNotThrow(() => {
		new vm.Script(scriptMatch[1]);
	}, 'Webview client script must parse without SyntaxError');

	// 2. Verify Source Control elements exist
	const requiredIds = [
		'commitMessageInput',
		'commitLengthSelector',
		'commitLengthBtn',
		'commitLengthMenu',
		'commitLengthLabel',
		'inlineGenerateBtn',
		'commitBtn',
		'commitPushBtn',
		'syncBtn',
		'stagedSection',
		'changesSection',
		'stageAllHeaderBtn',
		'discardAllHeaderBtn',
		'stagedFilesList',
		'unstagedFilesList',
		'graphSection',
		'graphCommitsList',
		'repoRootPath',
		'repoActionRow',
		'statusDot',
		'statusText',
		'codeReviewPanel',
		'accordion-git',
		'accordion-pr',
		'accordion-analytics',
		'accordion-settings'
	];
	for (const id of requiredIds) {
		assert.ok(html.includes(`id="${id}"`), `Webview HTML must include element id="${id}"`);
	}

	// 3. Verify no inline onclick handlers remain (strict CSP compliance)
	assert.equal(/onclick\s*=/i.test(html), false, 'HTML must not use inline onclick attributes');

	provider.dispose();
});

test('GitService & GitFileRefProvider - Real Git repo status, stageFile, unstageFile, diff ref, and commit', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitiq-scm-test-'));
	try {
		execFileSync('git', ['init'], { cwd: tmpDir, windowsHide: true });
		execFileSync('git', ['config', 'user.email', 'test@gitiq.dev'], { cwd: tmpDir, windowsHide: true });
		execFileSync('git', ['config', 'user.name', 'GitIQ Test'], { cwd: tmpDir, windowsHide: true });

		const trackedFile = path.join(tmpDir, 'app.ts');
		fs.writeFileSync(trackedFile, 'export const v = 1;\n', 'utf8');
		execFileSync('git', ['add', 'app.ts'], { cwd: tmpDir, windowsHide: true });
		execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: tmpDir, windowsHide: true });

		// Create an untracked file and modify tracked file
		const newFile = path.join(tmpDir, 'notes.md');
		fs.writeFileSync(newFile, '# Notes\n', 'utf8');
		fs.writeFileSync(trackedFile, 'export const v = 2;\n', 'utf8');

		const gitService = new GitService();
		const refProvider = new GitFileRefProvider(gitService);

		let changes = await gitService.getWorkingTreeFiles(tmpDir);
		assert.equal(changes.staged.length, 0);
		assert.equal(changes.unstaged.length, 2);

		// Stage single file
		await gitService.stageFile(tmpDir, 'app.ts');
		changes = await gitService.getWorkingTreeFiles(tmpDir);
		assert.equal(changes.staged.length, 1);
		assert.equal(changes.staged[0].path, 'app.ts');
		assert.equal(changes.staged[0].status, 'M');
		assert.equal(changes.unstaged.length, 1);
		assert.equal(changes.unstaged[0].path, 'notes.md');
		assert.equal(changes.unstaged[0].status, '?');

		// Verify GitFileRefProvider reads HEAD vs INDEX accurately
		const headContent = await refProvider.provideTextDocumentContent(
			GitFileRefProvider.buildUri(tmpDir, 'HEAD', 'app.ts')
		);
		const indexContent = await refProvider.provideTextDocumentContent(
			GitFileRefProvider.buildUri(tmpDir, 'INDEX', 'app.ts')
		);
		const emptyContent = await refProvider.provideTextDocumentContent(
			GitFileRefProvider.buildUri(tmpDir, 'EMPTY', 'app.ts')
		);
		assert.equal(headContent.trim(), 'export const v = 1;');
		assert.equal(indexContent.trim(), 'export const v = 2;');
		assert.equal(emptyContent, '');

		// Unstage single file
		await gitService.unstageFile(tmpDir, 'app.ts');
		changes = await gitService.getWorkingTreeFiles(tmpDir);
		assert.equal(changes.staged.length, 0);
		assert.equal(changes.unstaged.length, 2);

		refProvider.dispose();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('SidebarWebviewProvider - Handles stageFile, unstageFile, commitInline, and generateCommitInline messages', async () => {
	const rootPath = path.resolve('c:/projects/scm-actions');
	vscode.workspace.workspaceFolders = [{ uri: { fsPath: rootPath } }];

	let messageHandler;
	const postedMessages = [];
	const mockWebviewView = {
		description: undefined,
		webview: {
			options: {},
			html: '',
			onDidReceiveMessage: (handler) => {
				messageHandler = handler;
				return { dispose: () => {} };
			},
			postMessage: async (msg) => {
				postedMessages.push(msg);
				return true;
			}
		}
	};

	const calls = [];
	const mockGitService = {
		stageFile: async (_root, f) => calls.push(['stageFile', f]),
		unstageFile: async (_root, f) => calls.push(['unstageFile', f]),
		stageAll: async () => calls.push(['stageAll']),
		unstageAll: async () => calls.push(['unstageAll']),
		getStatusCounts: async () => ({ stagedCount: 1, uncommittedCount: 0, isClean: false }),
		commit: async (_root, msg) => calls.push(['commit', msg]),
		getWorkingTreeFiles: async () => ({ staged: [], unstaged: [] }),
		getAheadBehind: async () => ({ ahead: 0, behind: 0, hasUpstream: false }),
		getCommitHistory: async () => []
	};

	const mockCommitService = {
		generateCommitMessage: async () => ({
			message: { subject: 'feat(ui): add inline source control view', body: '- Added staging buttons' },
			isTruncated: false
		})
	};

	const mockDetector = {
		state: {
			status: 'detected',
			activeRepo: { id: rootPath, rootPath, repoName: 'test/repo', branch: 'main', stagedCount: 1, uncommittedCount: 0, isClean: false, isEmpty: false, statusSummary: '1 staged' },
			allRepos: []
		},
		getActiveRepository: () => ({ id: rootPath, rootPath, repoName: 'test/repo', branch: 'main' }),
		onDidChangeState: () => ({ dispose: () => {} }),
		refresh: async () => mockDetector.state
	};

	const provider = new SidebarWebviewProvider(
		{ fsPath: '/ext' },
		mockGitService,
		undefined,
		undefined,
		mockDetector,
		mockCommitService
	);

	provider.resolveWebviewView(mockWebviewView);

	await messageHandler({ command: 'stageFile', filePath: 'src/index.ts' });
	await messageHandler({ command: 'unstageFile', filePath: 'src/index.ts' });
	await messageHandler({ command: 'stageAll' });
	await messageHandler({ command: 'unstageAll' });
	await messageHandler({ command: 'generateCommitInline' });
	await messageHandler({ command: 'commitInline', message: 'feat(ui): manual commit message', pushAfter: false });

	assert.deepEqual(calls, [
		['stageFile', 'src/index.ts'],
		['unstageFile', 'src/index.ts'],
		['stageAll'],
		['unstageAll'],
		['commit', 'feat(ui): manual commit message']
	]);

	const setMsg = postedMessages.find((m) => m.type === 'setCommitMessage');
	assert.ok(setMsg, 'generateCommitInline should post setCommitMessage');
	assert.ok(setMsg.message.includes('feat(ui): add inline source control view'));
	assert.ok(setMsg.message.includes('- Added staging buttons'));

	const commitSuccess = postedMessages.find((m) => m.type === 'commitSuccess');
	assert.ok(commitSuccess, 'commitInline should post commitSuccess to clear the textarea');

	provider.dispose();
});

test('PromptBuilder & CommitMessageService - Short vs Long commit message generation modes', async () => {
	const builder = new PromptBuilder();
	const shortPrompt = builder.buildCommitMessagePrompt('diff --git a/a.ts b/a.ts\n+export const x = 1;', 'short');
	const longPrompt = builder.buildCommitMessagePrompt('diff --git a/a.ts b/a.ts\n+export const x = 1;', 'long');

	assert.ok(shortPrompt.prompt.includes('ONE concise, single-line Conventional Commit subject'));
	assert.ok(!shortPrompt.prompt.includes('Key Changes:'));
	assert.ok(longPrompt.prompt.includes('Key Changes:'));

	const mockGitService = {
		isGitRepository: async () => true,
		getStagedDiff: async () => ({ content: 'diff --git a/a.ts b/a.ts\n+const x = 1;', hasChanges: true })
	};
	const mockSettings = {
		getConfigurationSnapshot: async () => ({ provider: 'mcp', model: 'mcp' })
	};
	const mockProviderFactory = {
		getProvider: () => ({
			initialize: async () => {},
			generateCommitMessage: async () => ({
				message: { subject: 'feat(core): add value constant', body: 'Detailed explanation\n\nKey Changes:\n- a.ts: added x' },
				provider: 'mcp',
				model: 'mcp'
			})
		})
	};

	const svc = new CommitMessageService(
		mockGitService,
		mockSettings,
		builder,
		mockProviderFactory,
		new CommitMessageValidator()
	);

	const shortResult = await svc.generateCommitMessage('c:/repo', 'short');
	assert.equal(shortResult.message.subject, 'feat(core): add value constant');
	assert.equal(shortResult.message.body, undefined);

	const longResult = await svc.generateCommitMessage('c:/repo', 'long');
	assert.equal(longResult.message.subject, 'feat(core): add value constant');
	assert.ok(longResult.message.body && longResult.message.body.includes('Key Changes:'));
});

test('SidebarWebviewProvider - Passes Short/Long commitLength to CommitMessageService on generateCommitInline', async () => {
	const rootPath = path.resolve('c:/projects/scm-length');
	vscode.workspace.workspaceFolders = [{ uri: { fsPath: rootPath } }];

	let messageHandler;
	const mockWebviewView = {
		description: undefined,
		webview: {
			options: {},
			html: '',
			onDidReceiveMessage: (handler) => {
				messageHandler = handler;
				return { dispose: () => {} };
			},
			postMessage: async () => true
		}
	};

	const receivedLengths = [];
	const mockGitService = {
		getStatusCounts: async () => ({ stagedCount: 1, uncommittedCount: 0, isClean: false })
	};
	const mockCommitService = {
		generateCommitMessage: async (_root, length) => {
			receivedLengths.push(length);
			return { message: { subject: 'feat(ui): update' }, isTruncated: false };
		}
	};
	const mockDetector = {
		state: { status: 'detected', activeRepo: { id: rootPath, rootPath }, allRepos: [] },
		getActiveRepository: () => ({ id: rootPath, rootPath }),
		onDidChangeState: () => ({ dispose: () => {} })
	};

	const provider = new SidebarWebviewProvider(
		{ fsPath: '/ext' },
		mockGitService,
		undefined,
		undefined,
		mockDetector,
		mockCommitService
	);
	provider.resolveWebviewView(mockWebviewView);

	await messageHandler({ command: 'generateCommitInline', commitLength: 'short' });
	await messageHandler({ command: 'generateCommitInline', commitLength: 'long' });

	assert.deepEqual(receivedLengths, ['short', 'long']);
	provider.dispose();
});
