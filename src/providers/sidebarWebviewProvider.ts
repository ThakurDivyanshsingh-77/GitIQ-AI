import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { CommitMessageService } from '../services/commitMessageService';
import type { CommitMessageLength } from '../types/commit';
import type {
	AheadBehindInfo,
	CommitHistoryItem,
	GitFileChanges,
	GitService,
	WorkingTreeFile
} from '../services/gitService';
import type { LoggerService } from '../services/loggerService';
import type { RepositoryDetector, RepositoryDetectionState } from '../services/repositoryDetector';
import type { SettingsService } from '../services/SettingsService';
import { COMMAND_IDS } from '../utils/constants';
import { GitFileRefProvider } from './gitFileRefProvider';

export interface RepoState {
	hasWorkspace: boolean;
	isGitRepo: boolean;
	repoName: string;
	branch: string;
	remoteUrl?: string;
	activeProvider?: string;
}

export interface WebviewRepoState {
	status: 'detecting' | 'detected' | 'no-repo' | 'git-unavailable' | 'detection-failed';
	hasWorkspace: boolean;
	isGitRepo: boolean;
	repoName: string;
	rootPath?: string;
	branch: string;
	remoteUrl?: string;
	stagedCount?: number;
	uncommittedCount?: number;
	statusSummary?: string;
	totalReposCount?: number;
	errorMessage?: string;
	activeProvider?: string;
	stagedFiles?: WorkingTreeFile[];
	unstagedFiles?: WorkingTreeFile[];
	ahead?: number;
	behind?: number;
	hasUpstream?: boolean;
	recentCommits?: CommitHistoryItem[];
}

interface WebviewIncomingMessage {
	command: string;
	args?: unknown[];
	file?: string;
	line?: number;
	filePath?: string;
	staged?: boolean;
	status?: string;
	isUntracked?: boolean;
	message?: string;
	pushAfter?: boolean;
	commitLength?: CommitMessageLength;
	hash?: string;
}

/**
 * WebviewViewProvider that renders the GitIQ Source Control & AI Dashboard in the Activity Bar sidebar.
 * Combines native VS Code Source Control capabilities (manual/AI commit input, per-file +/- staging,
 * discard, diff preview, sync/push/pull, and commit graph) with all GitIQ AI tools.
 */
export class SidebarWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = 'gitiq.sidebarView';

	private _view?: vscode.WebviewView;
	private readonly _disposables: vscode.Disposable[] = [];

	public constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly gitService?: GitService,
		private readonly settingsService?: SettingsService,
		private readonly logger?: LoggerService,
		private readonly repositoryDetector?: RepositoryDetector,
		private readonly commitMessageService?: CommitMessageService,
		private readonly gitFileRefProvider?: GitFileRefProvider
	) {
		if (this.repositoryDetector) {
			this._disposables.push(
				this.repositoryDetector.onDidChangeState((detState) => {
					void this.pushRepoState(detState);
				})
			);
		}
	}

	public resolveWebviewView(webviewView: vscode.WebviewView): void {
		this._view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [this.extensionUri]
		};

		webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

		webviewView.webview.onDidReceiveMessage(async (data: WebviewIncomingMessage) => {
			if (!data || !data.command) {
				return;
			}
			this.logger?.info(`[SidebarWebview] Received command: "${data.command}"`);

			if (data.command === 'webviewReady') {
				if (this.repositoryDetector) {
					await this.pushRepoState();
					if (this.repositoryDetector.state.status === 'detecting') {
						await this.repositoryDetector.detectRepositories();
					}
				} else {
					await this.updateState();
				}
				return;
			}

			if (data.command === 'refresh') {
				await this.refreshRepositoryState();
				return;
			}

			if (data.command === 'openFolder') {
				await vscode.commands.executeCommand('vscode.openFolder');
				return;
			}

			if (data.command === 'initGit') {
				try {
					await vscode.commands.executeCommand('git.init');
					if (this.repositoryDetector) {
						setTimeout(() => {
							void this.repositoryDetector?.refresh();
						}, 800);
					}
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					this.logger?.warn(`git.init command failed: ${msg}`);
					void vscode.window.showErrorMessage(`GitIQ: Failed to initialize Git repository: ${msg}`);
				}
				return;
			}

			if (data.command === 'selectRepo') {
				if (this.repositoryDetector) {
					await this.repositoryDetector.selectActiveRepository();
				}
				return;
			}

			if (data.command === 'stageAll') {
				await this.handleStageAll();
				return;
			}

			if (data.command === 'unstageAll') {
				await this.handleUnstageAll();
				return;
			}

			if (data.command === 'stageFile' && typeof data.filePath === 'string') {
				await this.handleStageFile(data.filePath);
				return;
			}

			if (data.command === 'unstageFile' && typeof data.filePath === 'string') {
				await this.handleUnstageFile(data.filePath);
				return;
			}

			if (data.command === 'discardFile' && typeof data.filePath === 'string') {
				await this.handleDiscardFile(data.filePath, Boolean(data.isUntracked));
				return;
			}

			if (data.command === 'discardAll') {
				await this.handleDiscardAll();
				return;
			}

			if (data.command === 'openFileDiff' && typeof data.filePath === 'string') {
				await this.handleOpenFileDiff(data.filePath, Boolean(data.staged), data.status || 'M');
				return;
			}

			if (data.command === 'openFile' && typeof data.filePath === 'string') {
				await this.openFileAtLine(data.filePath, 1);
				return;
			}

			if (data.command === 'commitInline') {
				await this.handleCommitInline(data.message ?? '', Boolean(data.pushAfter));
				return;
			}

			if (data.command === 'generateCommitInline') {
				const length: CommitMessageLength = data.commitLength === 'short' ? 'short' : 'long';
				await this.handleGenerateCommitInline(length);
				return;
			}

			if (data.command === 'syncChanges') {
				await this.handleSyncChanges();
				return;
			}

			if (data.command === 'openFileAtLine' && typeof data.file === 'string') {
				await this.openFileAtLine(data.file, typeof data.line === 'number' ? data.line : 1);
				return;
			}

			try {
				if (Array.isArray(data.args)) {
					await vscode.commands.executeCommand(data.command, ...data.args);
				} else {
					await vscode.commands.executeCommand(data.command);
				}
			} catch (error: unknown) {
				const msg = error instanceof Error ? error.message : String(error);
				this.logger?.error(`Webview command execution error for "${data.command}": ${msg}`);
				void vscode.window.showErrorMessage(`GitIQ: Failed to run command: ${msg}`);
			}
		});

		if (this.repositoryDetector) {
			void this.pushRepoState();
			if (this.repositoryDetector.state.status === 'detecting') {
				void this.repositoryDetector.detectRepositories();
			}
		} else {
			void this.updateState();
		}
	}

	/**
	 * Posts Code Review progress, results, or error state to the sidebar Webview.
	 */
	public postCodeReviewState(state: unknown): void {
		if (this._view) {
			void this._view.webview.postMessage({
				type: 'codeReviewState',
				state
			});
		}
	}

	/**
	 * Opens a file in the editor and scrolls to the specified line number safely.
	 */
	public async openFileAtLine(filePath: string, line: number): Promise<void> {
		const basePath = this.getActiveWorkspacePath();
		if (!basePath) {
			return;
		}

		const fullPath = path.isAbsolute(filePath) ? filePath : path.resolve(basePath, filePath);

		try {
			const uri = vscode.Uri.file(fullPath);
			const doc = await vscode.workspace.openTextDocument(uri);
			const editor = await vscode.window.showTextDocument(doc, { preview: true });
			const targetLine = Math.max(0, Math.min(doc.lineCount - 1, (line > 0 ? line - 1 : 0)));
			const pos = new vscode.Position(targetLine, 0);
			editor.selection = new vscode.Selection(pos, pos);
			editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			this.logger?.warn(`Could not open file at ${fullPath}:${line} - ${msg}`);
			void vscode.window.showWarningMessage(`GitIQ: Could not open "${filePath}" at line ${line} (${msg})`);
		}
	}

	/**
	 * Computes the current repository state and pushes it to the Webview.
	 */
	public async updateState(): Promise<void> {
		if (this.repositoryDetector) {
			const detState = await this.repositoryDetector.detectRepositories();
			await this.pushRepoState(detState);
			return;
		}

		if (!this._view) {
			return;
		}

		const state = await this.getCurrentRepoState();
		if (state.isGitRepo && state.branch && state.branch !== 'unknown') {
			this._view.description = state.branch;
		} else {
			this._view.description = undefined;
		}
		void this._view.webview.postMessage({
			type: 'updateRepoState',
			state
		});
	}

	/**
	 * Pushes repository detection state and live Source Control data (changes, ahead/behind, commits)
	 * to the webview view.
	 */
	public async pushRepoState(detState?: RepositoryDetectionState): Promise<void> {
		if (!this._view) {
			return;
		}

		const current = detState ?? this.repositoryDetector?.state;
		if (!current) {
			return;
		}

		const activeRepo = current.activeRepo;
		if (activeRepo && activeRepo.branch && activeRepo.branch !== 'unknown') {
			this._view.description = activeRepo.branch;
		} else {
			this._view.description = undefined;
		}

		let repoName = 'No Workspace';
		if (current.status === 'detecting') {
			repoName = activeRepo?.repoName ?? 'Detecting...';
		} else if (current.status === 'detected' && activeRepo) {
			repoName = activeRepo.repoName;
		} else if (current.status === 'git-unavailable') {
			repoName = 'Git Unavailable';
		} else if (current.status === 'detection-failed') {
			repoName = 'Detection Failed';
		} else if (current.status === 'no-repo') {
			repoName = (vscode.workspace.workspaceFolders?.length ?? 0) > 0 ? 'No Git Repository' : 'No Workspace';
		}

		let fileChanges: GitFileChanges = { staged: [], unstaged: [] };
		let aheadBehind: AheadBehindInfo = { ahead: 0, behind: 0, hasUpstream: false };
		let recentCommits: CommitHistoryItem[] = [];

		if (current.status === 'detected' && activeRepo?.rootPath && this.gitService) {
			const rootPath = activeRepo.rootPath;
			const [filesRes, aheadRes, commitsRes] = await Promise.all([
				typeof this.gitService.getWorkingTreeFiles === 'function'
					? this.gitService.getWorkingTreeFiles(rootPath)
					: Promise.resolve({ staged: [], unstaged: [] }),
				typeof this.gitService.getAheadBehind === 'function'
					? this.gitService.getAheadBehind(rootPath)
					: Promise.resolve({ ahead: 0, behind: 0, hasUpstream: false }),
				typeof this.gitService.getCommitHistory === 'function'
					? this.gitService.getCommitHistory(rootPath, 6)
					: Promise.resolve([])
			]);
			fileChanges = filesRes;
			aheadBehind = aheadRes;
			recentCommits = commitsRes;
		}

		const payload: WebviewRepoState = {
			status: current.status,
			hasWorkspace: (vscode.workspace.workspaceFolders?.length ?? 0) > 0,
			isGitRepo: current.status === 'detected' && !!activeRepo,
			repoName,
			rootPath: activeRepo?.rootPath,
			branch: activeRepo?.branch ?? (current.status === 'detecting' ? 'Detecting...' : 'None'),
			remoteUrl: activeRepo?.remoteUrl,
			stagedCount: fileChanges.staged.length > 0 ? fileChanges.staged.length : activeRepo?.stagedCount,
			uncommittedCount:
				fileChanges.unstaged.length > 0 ? fileChanges.unstaged.length : activeRepo?.uncommittedCount,
			statusSummary: activeRepo?.statusSummary,
			totalReposCount: current.allRepos.length,
			errorMessage: current.errorMessage,
			activeProvider: this.settingsService?.getProvider() ?? 'groq',
			stagedFiles: fileChanges.staged,
			unstagedFiles: fileChanges.unstaged,
			ahead: aheadBehind.ahead,
			behind: aheadBehind.behind,
			hasUpstream: aheadBehind.hasUpstream,
			recentCommits
		};

		void this._view.webview.postMessage({
			type: 'updateRepoState',
			state: payload
		});
	}

	public dispose(): void {
		for (const d of this._disposables) {
			try {
				d.dispose();
			} catch {
				// Ignore
			}
		}
		this._disposables.length = 0;
	}

	private getActiveWorkspacePath(): string | undefined {
		const activeRoot = this.repositoryDetector?.getActiveRepository()?.rootPath;
		if (activeRoot) {
			return activeRoot;
		}
		return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	}

	private async refreshRepositoryState(): Promise<void> {
		await this.nudgeVsCodeGitStatus();
		if (this.repositoryDetector) {
			await this.repositoryDetector.refresh();
		} else {
			await this.updateState();
		}
	}

	private async nudgeVsCodeGitStatus(): Promise<void> {
		try {
			const workspacePath = this.getActiveWorkspacePath();
			if (!workspacePath) {
				return;
			}
			const ext = vscode.extensions.getExtension<{
				getAPI(version: number): { getRepository(uri: vscode.Uri): { status(): Promise<void> } | null };
			}>('vscode.git');
			if (ext?.isActive) {
				const repo = ext.exports?.getAPI?.(1)?.getRepository(vscode.Uri.file(workspacePath));
				if (repo && typeof repo.status === 'function') {
					await repo.status();
				}
			}
		} catch {
			// Non-fatal
		}
	}

	private async handleStageAll(): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			await vscode.commands.executeCommand(COMMAND_IDS.stageAll);
			return;
		}
		try {
			await this.gitService.stageAll(workspacePath);
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async handleUnstageAll(): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			return;
		}
		try {
			await this.gitService.unstageAll(workspacePath);
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async handleStageFile(filePath: string): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			return;
		}
		try {
			await this.gitService.stageFile(workspacePath, filePath);
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async handleUnstageFile(filePath: string): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			return;
		}
		try {
			await this.gitService.unstageFile(workspacePath, filePath);
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async handleDiscardFile(filePath: string, isUntracked: boolean): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			return;
		}
		const actionLabel = isUntracked ? 'Delete File' : 'Discard Changes';
		const promptMsg = isUntracked
			? `Are you sure you want to delete untracked file "${path.basename(filePath)}"? This cannot be undone.`
			: `Are you sure you want to discard changes in "${path.basename(filePath)}"? This is irreversible.`;
		const choice = await vscode.window.showWarningMessage(promptMsg, { modal: true }, actionLabel);
		if (choice !== actionLabel) {
			return;
		}

		try {
			await this.gitService.discardFile(workspacePath, filePath, isUntracked);
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async handleDiscardAll(): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			return;
		}
		const choice = await vscode.window.showWarningMessage(
			'Are you sure you want to discard ALL unstaged changes and remove untracked files? This cannot be undone.',
			{ modal: true },
			'Discard All Changes'
		);
		if (choice !== 'Discard All Changes') {
			return;
		}

		try {
			await this.gitService.discardAll(workspacePath);
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async handleOpenFileDiff(filePath: string, staged: boolean, status: string): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath) {
			return;
		}

		const fullPath = path.resolve(workspacePath, filePath);
		const fileUri = vscode.Uri.file(fullPath);

		if (status === '?') {
			await this.openFileAtLine(filePath, 1);
			return;
		}

		try {
			let leftUri: vscode.Uri;
			let rightUri: vscode.Uri;
			let title: string;
			const fileName = path.basename(filePath);

			if (staged) {
				leftUri =
					status === 'A'
						? GitFileRefProvider.buildUri(workspacePath, 'EMPTY', filePath)
						: GitFileRefProvider.buildUri(workspacePath, 'HEAD', filePath);
				rightUri =
					status === 'D'
						? GitFileRefProvider.buildUri(workspacePath, 'EMPTY', filePath)
						: GitFileRefProvider.buildUri(workspacePath, 'INDEX', filePath);
				title = `${fileName} (Index)`;
			} else {
				leftUri = GitFileRefProvider.buildUri(workspacePath, 'INDEX', filePath);
				rightUri =
					status === 'D'
						? GitFileRefProvider.buildUri(workspacePath, 'EMPTY', filePath)
						: fileUri;
				title = `${fileName} (Working Tree)`;
			}

			this.gitFileRefProvider?.refreshUri(leftUri);
			if (rightUri.scheme === GitFileRefProvider.scheme) {
				this.gitFileRefProvider?.refreshUri(rightUri);
			}

			await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
		} catch {
			await this.openFileAtLine(filePath, 1);
		}
	}

	private async handleCommitInline(rawMessage: string, pushAfter: boolean): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			return;
		}

		const message = rawMessage.trim();
		if (!message) {
			this.postScmFeedback('Please enter a commit message or click Generate.', 'warning');
			return;
		}

		try {
			const counts = await this.gitService.getStatusCounts(workspacePath);
			if (counts.stagedCount === 0) {
				if (counts.uncommittedCount > 0) {
					const choice = await vscode.window.showInformationMessage(
						`There are no staged changes to commit (${counts.uncommittedCount} unstaged). Stage all changes (git add .) and commit directly?`,
						{ modal: true },
						'Stage All & Commit'
					);
					if (choice !== 'Stage All & Commit') {
						return;
					}
					await this.gitService.stageAll(workspacePath);
				} else {
					this.postScmFeedback('No changes to commit.', 'warning');
					return;
				}
			}

			await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation?.Notification ?? 15,
					title: pushAfter ? '$(loading~spin) Committing and pushing changes...' : '$(loading~spin) Committing changes...',
					cancellable: false
				},
				async () => {
					await this.gitService!.commit(workspacePath, message);
					if (pushAfter) {
						await this.gitService!.push(workspacePath);
					}
				}
			);

			void this._view?.webview.postMessage({ type: 'commitSuccess' });
			this.postScmFeedback(pushAfter ? 'Committed and pushed successfully.' : 'Committed successfully.', 'success');
			void vscode.window.showInformationMessage(
				pushAfter ? '✓ Changes committed and pushed.' : '✓ Commit created successfully.'
			);
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			this.postScmFeedback(msg, 'error');
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async handleGenerateCommitInline(commitLength: CommitMessageLength = 'long'): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath) {
			this.postScmFeedback('No active Git repository detected.', 'warning');
			return;
		}

		if (!this.commitMessageService || !this.gitService) {
			await vscode.commands.executeCommand(COMMAND_IDS.generateCommitMessage);
			return;
		}

		try {
			const counts = await this.gitService.getStatusCounts(workspacePath);
			if (counts.stagedCount === 0) {
				if (counts.uncommittedCount > 0) {
					const choice = await vscode.window.showInformationMessage(
						`No staged changes found (${counts.uncommittedCount} unstaged files). Stage all changes (git add .) and generate commit message?`,
						'Stage All & Generate',
						'Cancel'
					);
					if (choice !== 'Stage All & Generate') {
						return;
					}
					await this.gitService.stageAll(workspacePath);
					await this.refreshRepositoryState();
				} else {
					this.postScmFeedback('No changes detected to generate a commit message.', 'warning');
					return;
				}
			}

			void this._view?.webview.postMessage({ type: 'generateInlineState', loading: true });

			const result = await this.commitMessageService.generateCommitMessage(workspacePath, commitLength);
			const fullMessage = result.message.body
				? `${result.message.subject}\n\n${result.message.body}`
				: result.message.subject;

			void this._view?.webview.postMessage({
				type: 'setCommitMessage',
				message: fullMessage
			});
			void this.syncNativeScmInputBox(fullMessage);

			if (result.isTruncated) {
				this.postScmFeedback('Large diff was truncated to fit model context.', 'warning');
			} else {
				this.postScmFeedback('', 'clear');
			}
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			this.postScmFeedback(msg, 'error');
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		} finally {
			void this._view?.webview.postMessage({ type: 'generateInlineState', loading: false });
		}
	}

	private async handleSyncChanges(): Promise<void> {
		const workspacePath = this.getActiveWorkspacePath();
		if (!workspacePath || !this.gitService) {
			return;
		}

		try {
			const info = await this.gitService.getAheadBehind(workspacePath);
			await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation?.Notification ?? 15,
					title: '$(sync~spin) Syncing changes with remote...',
					cancellable: false
				},
				async () => {
					if (info.hasUpstream) {
						await this.gitService!.pull(workspacePath);
					}
					await this.gitService!.push(workspacePath);
				}
			);
			this.postScmFeedback('Synced with remote successfully.', 'success');
			void vscode.window.showInformationMessage('✓ Synced changes with remote.');
			await this.refreshRepositoryState();
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			this.postScmFeedback(msg, 'error');
			void vscode.window.showErrorMessage(`GitIQ: ${msg}`);
		}
	}

	private async syncNativeScmInputBox(message: string): Promise<void> {
		try {
			const gitExtension = vscode.extensions.getExtension<{
				getAPI(version: number): { repositories: Array<{ inputBox: { value: string } }> };
			}>('vscode.git');
			if (gitExtension?.isActive) {
				const api = gitExtension.exports?.getAPI?.(1);
				if (api?.repositories?.length) {
					api.repositories[0].inputBox.value = message;
				}
			}
		} catch {
			// Ignore
		}
	}

	private postScmFeedback(text: string, level: 'info' | 'success' | 'warning' | 'error' | 'clear'): void {
		void this._view?.webview.postMessage({
			type: 'scmFeedback',
			text,
			level
		});
	}

	private async getCurrentRepoState(): Promise<RepoState> {
		const workspaceFolders = vscode.workspace.workspaceFolders;
		if (!workspaceFolders || workspaceFolders.length === 0) {
			return {
				hasWorkspace: false,
				isGitRepo: false,
				repoName: 'No Workspace Open',
				branch: 'None'
			};
		}

		const workspacePath = workspaceFolders[0].uri.fsPath;
		const folderName = path.basename(workspacePath);

		if (!this.gitService) {
			return {
				hasWorkspace: true,
				isGitRepo: false,
				repoName: folderName,
				branch: 'unknown'
			};
		}

		try {
			const isRepo = await this.gitService.isGitRepository(workspacePath);
			if (!isRepo) {
				return {
					hasWorkspace: true,
					isGitRepo: false,
					repoName: folderName,
					branch: 'Not a git repo'
				};
			}

			let repoName = folderName;
			let remoteUrl: string | undefined;
			try {
				remoteUrl = await this.gitService.getRemoteUrl(workspacePath);
				if (remoteUrl) {
					const match = remoteUrl.match(/[:/]([^/:]+\/[^/:]+?)(?:\.git)?$/);
					if (match && match[1]) {
						repoName = match[1];
					}
				}
			} catch {
				// Keep directory name
			}

			let branch = 'HEAD';
			try {
				branch = await this.gitService.getCurrentBranch(workspacePath);
			} catch {
				branch = 'unknown';
			}

			return {
				hasWorkspace: true,
				isGitRepo: true,
				repoName,
				branch,
				remoteUrl,
				activeProvider: this.settingsService?.getProvider() ?? 'groq'
			};
		} catch {
			return {
				hasWorkspace: true,
				isGitRepo: false,
				repoName: folderName,
				branch: 'unknown',
				activeProvider: this.settingsService?.getProvider() ?? 'groq'
			};
		}
	}

	private getInitialRenderState(): {
		repoName: string;
		branchName: string;
		isGitRepo: boolean;
		statusDotClass: string;
		statusText: string;
		rootPath?: string;
		actionRowHtml?: string;
		showSwitchBtn: boolean;
		switchCount: number;
	} {
		const current = this.repositoryDetector?.state;
		if (current && current.status === 'detected' && current.activeRepo) {
			const active = current.activeRepo;
			const summary = active.statusSummary ? ' • ' + active.statusSummary : '';
			return {
				repoName: active.repoName,
				branchName: active.branch,
				isGitRepo: true,
				statusDotClass: 'status-dot',
				statusText: active.branch + summary,
				rootPath: active.rootPath,
				showSwitchBtn: current.allRepos.length > 1,
				switchCount: current.allRepos.length
			};
		}

		const workspaceFolders = vscode.workspace.workspaceFolders;
		if (!workspaceFolders || workspaceFolders.length === 0) {
			return {
				repoName: 'No Workspace Open',
				branchName: '',
				isGitRepo: false,
				statusDotClass: 'status-dot warning',
				statusText: 'Open a folder to start working with Git',
				actionRowHtml:
					'<button class="repo-action-btn primary" data-action="openFolder">' +
						'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg> Open Folder' +
					'</button>',
				showSwitchBtn: false,
				switchCount: 0
			};
		}

		const folderPath = workspaceFolders[0].uri.fsPath;
		const folderName = path.basename(folderPath);

		try {
			const gitDirPath = path.join(folderPath, '.git');
			if (fs.existsSync(gitDirPath)) {
				let branch = 'main';
				try {
					let headPath = path.join(gitDirPath, 'HEAD');
					const stat = fs.statSync(gitDirPath);
					if (stat.isFile()) {
						const gitdirContent = fs.readFileSync(gitDirPath, 'utf8').trim();
						const match = gitdirContent.match(/^gitdir:\s*(.+)$/i);
						if (match && match[1]) {
							const resolvedGitDir = path.isAbsolute(match[1]) ? match[1] : path.resolve(folderPath, match[1]);
							headPath = path.join(resolvedGitDir, 'HEAD');
						}
					}
					if (fs.existsSync(headPath)) {
						const headContent = fs.readFileSync(headPath, 'utf8').trim();
						const refMatch = headContent.match(/^ref:\s*refs\/heads\/(.+)$/);
						if (refMatch && refMatch[1]) {
							branch = refMatch[1];
						} else if (/^[0-9a-f]{40}$/i.test(headContent)) {
							branch = headContent.slice(0, 7);
						}
					}
				} catch {
					branch = 'main';
				}

				return {
					repoName: folderName,
					branchName: branch,
					isGitRepo: true,
					statusDotClass: 'status-dot',
					statusText: branch,
					rootPath: folderPath,
					showSwitchBtn: false,
					switchCount: 1
				};
			}
		} catch {
			// Fall through
		}

		return {
			repoName: folderName,
			branchName: '',
			isGitRepo: false,
			statusDotClass: 'status-dot loading',
			statusText: 'Detecting repository...',
			showSwitchBtn: false,
			switchCount: 0
		};
	}

	private getHtmlForWebview(webview?: vscode.Webview): string {
		const initial = this.getInitialRenderState();
		const nonce = getNonce();
		const cspSource = webview?.cspSource ?? 'vscode-webview:';
		const placeholderBranch = initial.branchName ? ` on "${initial.branchName}"` : '';

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; font-src ${cspSource}; img-src ${cspSource} https: data:; script-src 'nonce-${nonce}' ${cspSource};">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>GitIQ Source Control</title>
	<style>
		:root {
			--bg-base: var(--vscode-sideBar-background, #181818);
			--section-bg: var(--vscode-sideBarSectionHeader-background, rgba(255, 255, 255, 0.03));
			--card-bg: rgba(255, 255, 255, 0.035);
			--card-hover-bg: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.07));
			--card-active-bg: rgba(255, 255, 255, 0.11);
			--border-color: var(--vscode-panel-border, rgba(255, 255, 255, 0.08));
			--border-hover-color: rgba(255, 255, 255, 0.18);
			--input-bg: var(--vscode-input-background, #262626);
			--input-fg: var(--vscode-input-foreground, #cccccc);
			--input-border: var(--vscode-input-border, rgba(255, 255, 255, 0.14));
			--input-placeholder: var(--vscode-input-placeholderForeground, #8b949e);
			--focus-border: var(--vscode-focusBorder, #0078d4);
			--btn-bg: var(--vscode-button-background, #0078d4);
			--btn-fg: var(--vscode-button-foreground, #ffffff);
			--btn-hover: var(--vscode-button-hoverBackground, #1a86d9);
			--btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(255, 255, 255, 0.09));
			--btn-sec-fg: var(--vscode-button-secondaryForeground, #ececec);
			--btn-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(255, 255, 255, 0.15));
			--badge-bg: var(--vscode-badge-background, #4d4d4d);
			--badge-fg: var(--vscode-badge-foreground, #ffffff);
			--text-primary: var(--vscode-sideBar-foreground, #cccccc);
			--text-bright: var(--vscode-foreground, #ececec);
			--text-muted: var(--vscode-descriptionForeground, #8b949e);
			--accent-blue: #3794ff;
			--accent-green: #3fb950;
			--accent-amber: #d29922;
			--git-modified: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d);
			--git-untracked: var(--vscode-gitDecoration-untrackedResourceForeground, #73c991);
			--git-added: var(--vscode-gitDecoration-addedResourceForeground, #81b88b);
			--git-deleted: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39);
			--git-renamed: var(--vscode-gitDecoration-renamedResourceForeground, #73c991);
			--font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
		}

		* {
			box-sizing: border-box;
			margin: 0;
			padding: 0;
		}

		svg, svg * {
			pointer-events: none;
		}

		body {
			background-color: var(--bg-base);
			color: var(--text-primary);
			font-family: var(--font-family);
			font-size: 13px;
			line-height: 1.4;
			padding: 6px 0 20px 0;
			user-select: none;
			-webkit-user-select: none;
			overflow-x: hidden;
		}

		/* Compact Native Repository Header */
		.repo-bar {
			padding: 4px 10px 8px 10px;
			border-bottom: 1px solid var(--border-color);
		}

		.repo-bar-top {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 6px;
		}

		.repo-identity {
			display: flex;
			align-items: center;
			gap: 6px;
			min-width: 0;
			flex: 1;
		}

		.repo-name-text {
			font-size: 12.5px;
			font-weight: 600;
			color: var(--text-bright);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}

		.repo-controls {
			display: flex;
			align-items: center;
			gap: 3px;
			flex-shrink: 0;
		}

		.icon-btn {
			background: transparent;
			border: none;
			color: var(--text-primary);
			cursor: pointer;
			width: 22px;
			height: 22px;
			border-radius: 4px;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			transition: background-color 0.12s ease, color 0.12s ease;
		}

		.icon-btn:hover {
			background: var(--card-hover-bg);
			color: var(--text-bright);
		}

		.icon-btn.accent-plus:hover {
			color: var(--git-untracked);
		}

		.icon-btn.accent-minus:hover {
			color: var(--git-modified);
		}

		.icon-btn.accent-discard:hover {
			color: var(--git-deleted);
		}

		.repo-status-line {
			display: flex;
			align-items: center;
			gap: 6px;
			margin-top: 3px;
			font-size: 11px;
			color: var(--text-muted);
		}

		.repo-root-path {
			font-size: 10.5px;
			color: var(--text-muted);
			font-family: var(--vscode-editor-font-family, monospace);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			margin-top: 2px;
			opacity: 0.78;
		}

		.repo-action-row {
			margin-top: 8px;
			display: flex;
			flex-wrap: wrap;
			gap: 6px;
		}

		.repo-action-btn {
			background: var(--btn-sec-bg);
			border: 1px solid var(--border-color);
			color: var(--btn-sec-fg);
			border-radius: 4px;
			padding: 4px 9px;
			font-size: 11px;
			font-weight: 500;
			cursor: pointer;
			display: inline-flex;
			align-items: center;
			gap: 5px;
		}

		.repo-action-btn:hover {
			background: var(--btn-sec-hover);
		}

		.repo-action-btn.primary {
			background: var(--btn-bg);
			border-color: var(--btn-bg);
			color: var(--btn-fg);
		}

		.repo-action-btn.primary:hover {
			background: var(--btn-hover);
		}

		.status-dot {
			width: 7px;
			height: 7px;
			border-radius: 50%;
			background-color: var(--accent-green);
			flex-shrink: 0;
		}

		.status-dot.loading {
			background-color: var(--accent-blue);
			animation: dotPulse 1.2s infinite ease-in-out;
		}

		.status-dot.warning {
			background-color: var(--accent-amber);
		}

		.status-dot.error {
			background-color: #f85149;
		}

		@keyframes dotPulse {
			0%, 100% { opacity: 0.35; transform: scale(0.9); }
			50% { opacity: 1; transform: scale(1.15); }
		}

		.repo-switch-btn {
			background: rgba(55, 148, 255, 0.14);
			color: var(--accent-blue);
			border: 1px solid rgba(55, 148, 255, 0.3);
			border-radius: 3px;
			padding: 1px 6px;
			font-size: 10px;
			font-weight: 500;
			cursor: pointer;
			display: inline-flex;
			align-items: center;
			gap: 3px;
		}

		.repo-switch-btn:hover {
			background: rgba(55, 148, 255, 0.25);
		}

		/* Source Control Commit Composer (VS Code Native Style) */
		.scm-composer {
			padding: 8px 10px 6px 10px;
			display: flex;
			flex-direction: column;
			gap: 6px;
		}

		.commit-input-wrap {
			position: relative;
			display: flex;
			flex-direction: column;
			background: var(--input-bg);
			border: 1px solid var(--input-border);
			border-radius: 6px;
			transition: border-color 0.15s ease, box-shadow 0.15s ease;
		}

		.commit-input-wrap:focus-within {
			border-color: var(--focus-border);
			box-shadow: 0 0 0 1px rgba(55, 148, 255, 0.22);
		}

		.commit-textarea {
			width: 100%;
			min-height: 36px;
			max-height: 150px;
			background: transparent;
			border: none;
			outline: none;
			color: var(--input-fg);
			font-family: var(--font-family);
			font-size: 12.5px;
			line-height: 1.4;
			padding: 7px 9px 4px 9px;
			resize: vertical;
		}

		.commit-textarea::placeholder {
			color: var(--input-placeholder);
		}

		.commit-input-footer {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 6px;
			padding: 4px 6px 5px 6px;
			border-top: 1px solid rgba(255, 255, 255, 0.05);
		}

		/* Antigravity-style Commit Length Selector Pill & Popover */
		.length-selector-wrap {
			position: relative;
			display: inline-flex;
			align-items: center;
		}

		.length-pill-btn {
			background: rgba(255, 255, 255, 0.04);
			color: var(--text-primary);
			border: 1px solid rgba(255, 255, 255, 0.1);
			border-radius: 12px;
			height: 22px;
			padding: 0 8px;
			font-size: 11px;
			font-weight: 500;
			cursor: pointer;
			display: inline-flex;
			align-items: center;
			gap: 5px;
			transition: background-color 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease, color 0.16s ease;
		}

		.length-pill-btn:hover,
		.length-selector-wrap.open .length-pill-btn {
			background: linear-gradient(135deg, rgba(55, 148, 255, 0.16), rgba(163, 113, 247, 0.14));
			border-color: rgba(88, 166, 255, 0.45);
			color: var(--text-bright);
			box-shadow: 0 0 10px rgba(88, 166, 255, 0.18);
		}

		.length-pill-dot {
			color: #79c0ff;
			display: inline-flex;
			align-items: center;
		}

		.length-pill-chevron {
			opacity: 0.7;
			transition: transform 0.15s ease;
			display: inline-flex;
			align-items: center;
		}

		.length-selector-wrap.open .length-pill-chevron {
			transform: rotate(180deg);
		}

		.length-menu {
			position: absolute;
			left: 0;
			top: calc(100% + 4px);
			min-width: 196px;
			background: var(--vscode-menu-background, #202226);
			border: 1px solid rgba(255, 255, 255, 0.14);
			border-radius: 8px;
			padding: 4px;
			box-shadow: 0 8px 24px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(88, 166, 255, 0.08);
			display: none;
			flex-direction: column;
			gap: 2px;
			z-index: 50;
		}

		.length-selector-wrap.open .length-menu {
			display: flex;
		}

		.length-option {
			background: transparent;
			border: none;
			border-radius: 5px;
			padding: 6px 8px;
			cursor: pointer;
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 8px;
			text-align: left;
			color: var(--text-primary);
			transition: background-color 0.12s ease, color 0.12s ease;
		}

		.length-option:hover {
			background: rgba(255, 255, 255, 0.08);
			color: var(--text-bright);
		}

		.length-option.active {
			background: linear-gradient(135deg, rgba(55, 148, 255, 0.18), rgba(163, 113, 247, 0.12));
			color: var(--text-bright);
		}

		.length-option-text {
			display: flex;
			flex-direction: column;
			gap: 1px;
		}

		.length-option-title {
			font-size: 11.5px;
			font-weight: 600;
			display: flex;
			align-items: center;
			gap: 5px;
		}

		.length-option-desc {
			font-size: 10px;
			color: var(--text-muted);
		}

		.length-option-check {
			color: var(--accent-blue);
			font-size: 11px;
			font-weight: 700;
			opacity: 0;
		}

		.length-option.active .length-option-check {
			opacity: 1;
		}

		.input-inline-actions {
			display: flex;
			align-items: center;
			gap: 4px;
		}

		.generate-inline-btn {
			background: linear-gradient(135deg, rgba(55, 148, 255, 0.2), rgba(137, 87, 229, 0.18));
			color: var(--text-bright);
			border: 1px solid rgba(88, 166, 255, 0.42);
			border-radius: 12px;
			padding: 0 9px;
			height: 22px;
			font-size: 11px;
			font-weight: 500;
			cursor: pointer;
			display: inline-flex;
			align-items: center;
			gap: 4px;
			transition: background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
		}

		.generate-inline-btn:hover {
			background: linear-gradient(135deg, rgba(55, 148, 255, 0.34), rgba(137, 87, 229, 0.28));
			border-color: var(--accent-blue);
			box-shadow: 0 0 10px rgba(88, 166, 255, 0.25);
		}

		.generate-inline-btn:disabled {
			opacity: 0.6;
			cursor: wait;
		}

		.clear-msg-btn {
			background: transparent;
			border: none;
			color: var(--text-muted);
			cursor: pointer;
			width: 18px;
			height: 22px;
			font-size: 11px;
			border-radius: 3px;
			display: none;
			align-items: center;
			justify-content: center;
		}

		.clear-msg-btn.visible {
			display: inline-flex;
		}

		.clear-msg-btn:hover {
			color: var(--text-bright);
			background: var(--card-hover-bg);
		}

		/* Primary Commit & Sync Action Buttons */
		.scm-primary-buttons {
			display: flex;
			gap: 4px;
		}

		.scm-btn-group {
			display: flex;
			flex: 1;
			min-width: 0;
		}

		.scm-btn {
			background: var(--btn-bg);
			color: var(--btn-fg);
			border: none;
			height: 28px;
			padding: 0 10px;
			font-size: 12px;
			font-weight: 500;
			cursor: pointer;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			gap: 6px;
			border-radius: 3px;
			transition: background-color 0.12s ease;
			white-space: nowrap;
		}

		.scm-btn:hover {
			background: var(--btn-hover);
		}

		.scm-btn.split-main {
			flex: 1;
			border-top-right-radius: 0;
			border-bottom-right-radius: 0;
		}

		.scm-btn.split-side {
			width: 28px;
			padding: 0;
			border-left: 1px solid rgba(255, 255, 255, 0.22);
			border-top-left-radius: 0;
			border-bottom-left-radius: 0;
		}

		.scm-btn.secondary {
			background: var(--btn-sec-bg);
			color: var(--btn-sec-fg);
			border: 1px solid var(--border-color);
		}

		.scm-btn.secondary:hover {
			background: var(--btn-sec-hover);
		}

		.scm-feedback {
			font-size: 11px;
			padding: 4px 8px;
			border-radius: 3px;
			display: none;
			line-height: 1.35;
		}

		.scm-feedback.show {
			display: block;
		}

		.scm-feedback.warning {
			background: rgba(210, 153, 34, 0.14);
			color: #e3b341;
			border-left: 2px solid var(--accent-amber);
		}

		.scm-feedback.error {
			background: rgba(248, 81, 73, 0.14);
			color: #ff7b72;
			border-left: 2px solid #f85149;
		}

		.scm-feedback.success {
			background: rgba(63, 185, 80, 0.14);
			color: #7ee787;
			border-left: 2px solid var(--accent-green);
		}

		/* Collapsible Native Source Control Tree Sections */
		.scm-section {
			margin-top: 2px;
			border-top: 1px solid var(--border-color);
		}

		.scm-section-header {
			display: flex;
			align-items: center;
			justify-content: space-between;
			height: 24px;
			padding: 0 8px 0 6px;
			cursor: pointer;
			background: var(--section-bg);
			font-size: 11px;
			font-weight: 700;
			letter-spacing: 0.4px;
			text-transform: uppercase;
			color: var(--text-primary);
		}

		.scm-section-header:hover {
			background: var(--card-hover-bg);
		}

		.scm-section-left {
			display: flex;
			align-items: center;
			gap: 4px;
			min-width: 0;
		}

		.scm-chevron {
			display: inline-flex;
			align-items: center;
			justify-content: center;
			transition: transform 0.15s ease;
		}

		.scm-section.collapsed .scm-chevron {
			transform: rotate(-90deg);
		}

		.scm-section.collapsed .scm-section-body {
			display: none;
		}

		.scm-section-right {
			display: flex;
			align-items: center;
			gap: 2px;
		}

		.count-badge {
			background: var(--badge-bg);
			color: var(--badge-fg);
			border-radius: 10px;
			padding: 0 6px;
			min-width: 18px;
			height: 16px;
			font-size: 10.5px;
			font-weight: 600;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			margin-left: 3px;
		}

		/* File Change Rows (VS Code SCM Style) */
		.file-list {
			display: flex;
			flex-direction: column;
			padding: 2px 0;
		}

		.file-row {
			display: flex;
			align-items: center;
			height: 24px;
			padding: 0 8px 0 18px;
			gap: 6px;
			cursor: pointer;
			font-size: 12.5px;
			transition: background-color 0.08s ease;
		}

		.file-row:hover {
			background: var(--card-hover-bg);
		}

		.file-icon {
			display: inline-flex;
			align-items: center;
			color: var(--text-muted);
			flex-shrink: 0;
		}

		.file-label {
			flex: 1;
			min-width: 0;
			display: flex;
			align-items: baseline;
			gap: 5px;
			overflow: hidden;
		}

		.file-name {
			color: var(--text-bright);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			flex-shrink: 0;
			max-width: 65%;
		}

		.file-dir {
			font-size: 11px;
			color: var(--text-muted);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			opacity: 0.8;
		}

		.file-row-actions {
			display: flex;
			align-items: center;
			gap: 1px;
			flex-shrink: 0;
			opacity: 0.72;
			transition: opacity 0.1s ease;
		}

		.file-row:hover .file-row-actions {
			opacity: 1;
		}

		.row-btn {
			background: transparent;
			border: none;
			color: var(--text-primary);
			cursor: pointer;
			width: 20px;
			height: 20px;
			border-radius: 3px;
			display: inline-flex;
			align-items: center;
			justify-content: center;
		}

		.row-btn:hover {
			background: rgba(255, 255, 255, 0.14);
			color: #ffffff;
		}

		.row-btn.stage-btn:hover {
			color: var(--git-untracked);
		}

		.row-btn.unstage-btn:hover {
			color: var(--git-modified);
		}

		.row-btn.discard-btn:hover {
			color: var(--git-deleted);
		}

		.file-status-letter {
			width: 14px;
			text-align: center;
			font-size: 11px;
			font-weight: 700;
			flex-shrink: 0;
		}

		.file-status-M { color: var(--git-modified); }
		.file-status-U, .file-status-Q { color: var(--git-untracked); }
		.file-status-A { color: var(--git-added); }
		.file-status-D { color: var(--git-deleted); }
		.file-status-R, .file-status-C { color: var(--git-renamed); }

		.clean-tree-note {
			padding: 8px 14px;
			font-size: 11.5px;
			color: var(--text-muted);
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 8px;
		}

		/* Graph / Recent Commits (Screenshot 2 Style) */
		.graph-list {
			padding: 4px 10px 6px 12px;
			display: flex;
			flex-direction: column;
		}

		.graph-row {
			display: flex;
			align-items: center;
			gap: 8px;
			height: 24px;
			cursor: pointer;
			padding: 0 4px;
			border-radius: 3px;
			position: relative;
		}

		.graph-row:hover {
			background: var(--card-hover-bg);
		}

		.graph-lane {
			width: 14px;
			height: 24px;
			display: flex;
			align-items: center;
			justify-content: center;
			position: relative;
			flex-shrink: 0;
		}

		.graph-lane::before {
			content: '';
			position: absolute;
			top: 0;
			bottom: 0;
			width: 1.5px;
			background: var(--accent-blue);
			opacity: 0.7;
		}

		.graph-row:first-child .graph-lane::before {
			top: 50%;
		}

		.graph-row:last-child .graph-lane::before {
			bottom: 50%;
		}

		.graph-dot {
			width: 7px;
			height: 7px;
			border-radius: 50%;
			background: var(--accent-blue);
			border: 1.5px solid var(--bg-base);
			z-index: 1;
		}

		.graph-subject {
			flex: 1;
			min-width: 0;
			font-size: 12px;
			color: var(--text-bright);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}

		.graph-meta {
			font-size: 10.5px;
			color: var(--text-muted);
			font-family: var(--vscode-editor-font-family, monospace);
			flex-shrink: 0;
		}

		/* Quick Actions Grid & All Tools (Preserved GitIQ Features) */
		.padded-section {
			padding: 8px 10px 4px 10px;
		}

		.quick-actions-grid {
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 6px;
		}

		.action-card {
			background: var(--card-bg);
			border: 1px solid var(--border-color);
			border-radius: 6px;
			padding: 9px 9px;
			cursor: pointer;
			text-align: left;
			display: flex;
			flex-direction: column;
			gap: 3px;
			transition: background-color 0.12s ease, border-color 0.12s ease;
		}

		.action-card:hover {
			background: var(--card-hover-bg);
			border-color: var(--border-hover-color);
		}

		.action-card:active {
			background: var(--card-active-bg);
		}

		.action-card .card-top {
			display: flex;
			align-items: center;
			gap: 6px;
		}

		.action-card .card-icon {
			display: flex;
			align-items: center;
			justify-content: center;
			color: var(--accent-blue);
		}

		.action-card .card-title {
			font-size: 12.5px;
			font-weight: 600;
			color: var(--text-bright);
		}

		.action-card .card-subtitle {
			font-size: 10.5px;
			color: var(--text-muted);
			line-height: 1.25;
		}

		/* Code Review Active Panel */
		.code-review-panel {
			background: var(--card-bg);
			border: 1px solid var(--border-color);
			border-radius: 6px;
			padding: 10px;
			margin: 8px 10px;
			display: flex;
			flex-direction: column;
			gap: 8px;
		}

		.review-header-row {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 8px;
		}

		.review-header-title {
			font-size: 12.5px;
			font-weight: 600;
			color: var(--text-bright);
			display: flex;
			align-items: center;
			gap: 6px;
		}

		.review-target-badge {
			font-size: 10.5px;
			font-weight: 500;
			padding: 2px 6px;
			border-radius: 4px;
			background: rgba(55, 148, 255, 0.15);
			color: var(--accent-blue);
			border: 1px solid rgba(55, 148, 255, 0.3);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			max-width: 140px;
		}

		.review-dismiss-btn {
			background: transparent;
			border: none;
			color: var(--text-muted);
			cursor: pointer;
			padding: 2px 4px;
			border-radius: 4px;
			font-size: 11px;
		}

		.review-dismiss-btn:hover {
			color: #ffffff;
			background: rgba(255, 255, 255, 0.1);
		}

		.severity-counts {
			display: flex;
			gap: 5px;
			flex-wrap: wrap;
		}

		.severity-pill {
			font-size: 10.5px;
			font-weight: 600;
			padding: 2px 7px;
			border-radius: 12px;
			display: inline-flex;
			align-items: center;
			gap: 4px;
		}

		.severity-pill.critical {
			background: rgba(248, 81, 73, 0.15);
			color: #ff7b72;
			border: 1px solid rgba(248, 81, 73, 0.35);
		}

		.severity-pill.high {
			background: rgba(240, 136, 62, 0.15);
			color: #f0883e;
			border: 1px solid rgba(240, 136, 62, 0.35);
		}

		.severity-pill.medium {
			background: rgba(227, 179, 65, 0.15);
			color: #e3b341;
			border: 1px solid rgba(227, 179, 65, 0.35);
		}

		.severity-pill.low {
			background: rgba(63, 185, 80, 0.15);
			color: #7ee787;
			border: 1px solid rgba(63, 185, 80, 0.35);
		}

		.review-summary-text {
			font-size: 11.5px;
			color: var(--text-muted);
			line-height: 1.4;
			background: rgba(0, 0, 0, 0.2);
			padding: 8px 10px;
			border-radius: 4px;
			border-left: 3px solid var(--accent-blue);
		}

		.findings-list {
			display: flex;
			flex-direction: column;
			gap: 6px;
			max-height: 360px;
			overflow-y: auto;
			padding-right: 2px;
		}

		.finding-card {
			background: rgba(255, 255, 255, 0.02);
			border: 1px solid var(--border-color);
			border-radius: 5px;
			overflow: hidden;
		}

		.finding-header {
			padding: 8px 10px;
			cursor: pointer;
			display: flex;
			flex-direction: column;
			gap: 4px;
		}

		.finding-title-row {
			display: flex;
			align-items: flex-start;
			justify-content: space-between;
			gap: 6px;
		}

		.finding-title {
			font-size: 12px;
			font-weight: 600;
			color: var(--text-bright);
			line-height: 1.3;
		}

		.finding-meta {
			display: flex;
			align-items: center;
			gap: 6px;
			font-size: 10.5px;
			color: var(--text-muted);
		}

		.finding-file-link {
			color: var(--accent-blue);
			cursor: pointer;
			display: inline-flex;
			align-items: center;
			gap: 3px;
		}

		.finding-file-link:hover {
			text-decoration: underline;
		}

		.finding-details {
			display: none;
			padding: 8px 10px;
			border-top: 1px solid var(--border-color);
			background: rgba(0, 0, 0, 0.15);
			font-size: 11px;
			line-height: 1.4;
			color: var(--text-primary);
		}

		.finding-card.open .finding-details {
			display: block;
		}

		.finding-detail-section {
			margin-bottom: 6px;
		}

		.finding-detail-label {
			font-size: 10px;
			font-weight: 600;
			text-transform: uppercase;
			color: var(--text-muted);
			margin-bottom: 2px;
		}

		.finding-code-block {
			background: rgba(0, 0, 0, 0.4);
			border: 1px solid var(--border-color);
			border-radius: 4px;
			padding: 6px 8px;
			font-family: var(--vscode-editor-font-family, monospace);
			font-size: 11px;
			color: #7ee787;
			overflow-x: auto;
			white-space: pre-wrap;
			word-break: break-all;
			margin-top: 4px;
		}

		.review-actions-row {
			display: flex;
			gap: 6px;
			margin-top: 4px;
		}

		.review-btn {
			flex: 1;
			background: var(--btn-sec-bg);
			border: 1px solid var(--border-color);
			color: var(--btn-sec-fg);
			padding: 5px 10px;
			border-radius: 4px;
			font-size: 11px;
			font-weight: 500;
			cursor: pointer;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			gap: 5px;
		}

		.review-btn:hover {
			background: var(--btn-sec-hover);
		}

		.review-btn.primary {
			background: var(--btn-bg);
			color: var(--btn-fg);
			border: none;
		}

		.review-btn.primary:hover {
			background: var(--btn-hover);
		}

		.spinner {
			width: 12px;
			height: 12px;
			border: 2px solid rgba(55, 148, 255, 0.3);
			border-top-color: var(--accent-blue);
			border-radius: 50%;
			animation: spin 0.8s linear infinite;
			display: inline-block;
		}

		@keyframes spin {
			to { transform: rotate(360deg); }
		}

		/* All Tools Accordions */
		.tools-list {
			display: flex;
			flex-direction: column;
			gap: 5px;
		}

		.tool-accordion {
			border: 1px solid var(--border-color);
			border-radius: 6px;
			background: var(--card-bg);
			overflow: hidden;
		}

		.tool-header {
			display: flex;
			align-items: center;
			padding: 8px 10px;
			cursor: pointer;
			gap: 8px;
		}

		.tool-header:hover {
			background: var(--card-hover-bg);
		}

		.tool-header .tool-icon {
			color: var(--text-muted);
			display: flex;
			align-items: center;
			justify-content: center;
			flex-shrink: 0;
		}

		.tool-info {
			flex: 1;
			min-width: 0;
		}

		.tool-title {
			font-size: 12.5px;
			font-weight: 600;
			color: var(--text-bright);
		}

		.tool-desc {
			font-size: 10.5px;
			color: var(--text-muted);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}

		.tool-chevron {
			color: var(--text-muted);
			transition: transform 0.15s ease;
			display: flex;
			align-items: center;
			justify-content: center;
		}

		.tool-accordion.open .tool-chevron {
			transform: rotate(90deg);
		}

		.tool-content {
			display: none;
			border-top: 1px solid var(--border-color);
			background: rgba(0, 0, 0, 0.14);
			padding: 4px 6px;
			flex-direction: column;
			gap: 2px;
		}

		.tool-accordion.open .tool-content {
			display: flex;
		}

		.sub-item-btn {
			display: flex;
			align-items: center;
			gap: 8px;
			padding: 6px 8px;
			background: transparent;
			border: none;
			border-radius: 4px;
			color: var(--text-primary);
			font-size: 12px;
			text-align: left;
			cursor: pointer;
			width: 100%;
		}

		.sub-item-btn svg {
			flex-shrink: 0;
			color: var(--text-muted);
		}

		.sub-item-btn:hover {
			background: var(--card-hover-bg);
			color: #ffffff;
		}

		.sub-item-btn:hover svg {
			color: var(--accent-blue);
		}

		.footer-note {
			margin-top: 14px;
			text-align: center;
			font-size: 10.5px;
			color: var(--text-muted);
			opacity: 0.6;
		}
	</style>
</head>
<body>
	<!-- 1. Compact Repository Status Bar -->
	<div class="repo-bar" id="repoCard">
		<div class="repo-bar-top">
			<div class="repo-identity">
				<div class="${initial.statusDotClass}" id="statusDot"></div>
				<span class="repo-name-text" id="repoName">${escapeHtmlServer(initial.repoName)}</span>
				<button class="repo-switch-btn" id="switchRepoBtn" title="Switch active Git repository" style="${initial.showSwitchBtn ? 'display: inline-flex;' : 'display: none;'}">
					<span id="repoCountText">${initial.switchCount > 1 ? `Switch (${initial.switchCount})` : 'Switch'}</span>
				</button>
			</div>
			<div class="repo-controls">
				<button class="icon-btn" data-cmd="${COMMAND_IDS.pull}" title="Pull">
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
				</button>
				<button class="icon-btn" data-cmd="${COMMAND_IDS.push}" title="Push">
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
				</button>
				<button class="icon-btn" id="refreshBtn" title="Refresh Source Control">
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
						<path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2"/>
					</svg>
				</button>
			</div>
		</div>
		<div class="repo-status-line">
			<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>
			<span id="statusText">${escapeHtmlServer(initial.statusText)}</span>
		</div>
		<div class="repo-root-path" id="repoRootPath" style="${initial.rootPath ? 'display: block;' : 'display: none;'}">${escapeHtmlServer(initial.rootPath || '')}</div>
		<div class="repo-action-row" id="repoActionRow" style="${initial.actionRowHtml ? 'display: flex;' : 'display: none;'}">${initial.actionRowHtml || ''}</div>
	</div>

	<!-- 2. Native Source Control Commit Composer & Changes -->
	<div id="scmMainContainer" style="${initial.isGitRepo ? 'display: block;' : 'display: none;'}">
		<div class="scm-composer">
			<div class="commit-input-wrap">
				<textarea
					id="commitMessageInput"
					class="commit-textarea"
					rows="2"
					placeholder="Message (Ctrl+Enter to commit${escapeHtmlServer(placeholderBranch)})"
				></textarea>
				<div class="commit-input-footer">
					<div class="length-selector-wrap" id="commitLengthSelector">
						<button type="button" class="length-pill-btn" id="commitLengthBtn" title="Choose AI commit message length">
							<span class="length-pill-dot">
								<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z"/></svg>
							</span>
							<span id="commitLengthLabel">Long</span>
							<span class="length-pill-chevron">
								<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"/></svg>
							</span>
						</button>
						<div class="length-menu" id="commitLengthMenu">
							<button type="button" class="length-option" data-commit-length="short">
								<div class="length-option-text">
									<span class="length-option-title">Short</span>
									<span class="length-option-desc">1-line concise commit</span>
								</div>
								<span class="length-option-check">✓</span>
							</button>
							<button type="button" class="length-option active" data-commit-length="long">
								<div class="length-option-text">
									<span class="length-option-title">Long</span>
									<span class="length-option-desc">Summary &amp; key change bullets</span>
								</div>
								<span class="length-option-check">✓</span>
							</button>
						</div>
					</div>
					<div class="input-inline-actions">
						<button type="button" class="clear-msg-btn" id="clearCommitMsgBtn" title="Clear commit message">✕</button>
						<button type="button" class="generate-inline-btn" id="inlineGenerateBtn" title="Generate commit message with AI">
							<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z"/></svg>
							<span id="inlineGenerateLabel">Generate</span>
						</button>
					</div>
				</div>
			</div>

			<div class="scm-primary-buttons">
				<div class="scm-btn-group">
					<button type="button" class="scm-btn split-main" id="commitBtn" title="Commit staged changes (Ctrl+Enter)">
						<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
						<span>Commit</span>
					</button>
					<button type="button" class="scm-btn split-side" id="commitPushBtn" title="Commit & Push">
						<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
					</button>
				</div>
				<button type="button" class="scm-btn secondary" id="syncBtn" title="Pull and Push changes with remote" style="display: none;">
					<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2"/></svg>
					<span id="syncBtnLabel">Sync</span>
				</button>
			</div>

			<div id="scmFeedback" class="scm-feedback"></div>
		</div>

		<!-- Staged Changes -->
		<div class="scm-section" id="stagedSection" style="display: none;">
			<div class="scm-section-header" data-toggle-section="stagedSection">
				<div class="scm-section-left">
					<span class="scm-chevron">
						<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
					</span>
					<span>Staged Changes</span>
					<span class="count-badge" id="stagedCountBadge">0</span>
				</div>
				<div class="scm-section-right">
					<button type="button" class="icon-btn accent-minus" data-action="unstageAll" title="Unstage All Changes (-)">
						<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="5" y1="12" x2="19" y2="12"/></svg>
					</button>
				</div>
			</div>
			<div class="scm-section-body">
				<div class="file-list" id="stagedFilesList"></div>
			</div>
		</div>

		<!-- Changes (Unstaged & Untracked) -->
		<div class="scm-section" id="changesSection">
			<div class="scm-section-header" data-toggle-section="changesSection">
				<div class="scm-section-left">
					<span class="scm-chevron">
						<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
					</span>
					<span>Changes</span>
					<span class="count-badge" id="unstagedCountBadge">0</span>
				</div>
				<div class="scm-section-right">
					<button type="button" class="icon-btn accent-discard" data-action="discardAll" title="Discard All Changes" id="discardAllHeaderBtn" style="display: none;">
						<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>
					</button>
					<button type="button" class="icon-btn accent-plus" data-action="stageAll" title="Stage All Changes (git add .)" id="stageAllHeaderBtn" style="display: none;">
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M12 5v14M5 12h14"/></svg>
					</button>
				</div>
			</div>
			<div class="scm-section-body">
				<div class="file-list" id="unstagedFilesList">
					<div class="clean-tree-note"><span>Working tree clean</span></div>
				</div>
			</div>
		</div>
	</div>

	<!-- 3. AI Quick Actions (All Original Features) -->
	<div class="scm-section" id="quickActionsSection">
		<div class="scm-section-header" data-toggle-section="quickActionsSection">
			<div class="scm-section-left">
				<span class="scm-chevron">
					<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
				</span>
				<span>AI Quick Actions</span>
			</div>
		</div>
		<div class="scm-section-body padded-section">
			<div class="quick-actions-grid">
				<div class="action-card" data-cmd="${COMMAND_IDS.generateCommitMessage}">
					<div class="card-top">
						<div class="card-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><line x1="1.05" y1="12" x2="8" y2="12"/><line x1="16" y1="12" x2="22.95" y2="12"/></svg>
						</div>
						<div class="card-title">AI Commit</div>
					</div>
					<div class="card-subtitle">Generate &amp; commit</div>
				</div>

				<div class="action-card" data-cmd="${COMMAND_IDS.aiCodeReview}">
					<div class="card-top">
						<div class="card-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>
						</div>
						<div class="card-title">Code Review</div>
					</div>
					<div class="card-subtitle">Review your changes</div>
				</div>

				<div class="action-card" data-cmd="${COMMAND_IDS.generatePullRequest}">
					<div class="card-top">
						<div class="card-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" y1="9" x2="6" y2="21"/></svg>
						</div>
						<div class="card-title">Create PR</div>
					</div>
					<div class="card-subtitle">Prepare pull request</div>
				</div>

				<div class="action-card" data-cmd="${COMMAND_IDS.viewCommitHistory}">
					<div class="card-top">
						<div class="card-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
						</div>
						<div class="card-title">History</div>
					</div>
					<div class="card-subtitle">Explore commits</div>
				</div>
			</div>
		</div>
	</div>

	<!-- AI Code Review Active Panel -->
	<div id="codeReviewPanel" class="code-review-panel" style="display: none;"></div>

	<!-- 4. Commit Graph Section (Like VS Code Source Control Graph) -->
	<div class="scm-section" id="graphSection" style="${initial.isGitRepo ? 'display: block;' : 'display: none;'}">
		<div class="scm-section-header" data-toggle-section="graphSection">
			<div class="scm-section-left">
				<span class="scm-chevron">
					<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
				</span>
				<span>Graph</span>
			</div>
			<div class="scm-section-right">
				<button type="button" class="icon-btn" data-cmd="${COMMAND_IDS.explainCommit}" title="AI Explain a Commit">
					<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z"/></svg>
				</button>
				<button type="button" class="icon-btn" data-cmd="${COMMAND_IDS.viewCommitHistory}" title="Open Full Commit History">
					<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
				</button>
			</div>
		</div>
		<div class="scm-section-body">
			<div class="graph-list" id="graphCommitsList">
				<div class="clean-tree-note"><span>Loading commits...</span></div>
			</div>
		</div>
	</div>

	<!-- 5. All Tools Section (All Accordions Preserved) -->
	<div class="scm-section" id="allToolsSection">
		<div class="scm-section-header" data-toggle-section="allToolsSection">
			<div class="scm-section-left">
				<span class="scm-chevron">
					<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
				</span>
				<span>All Tools</span>
			</div>
		</div>
		<div class="scm-section-body padded-section">
			<div class="tools-list">
				<!-- Git & GitHub -->
				<div class="tool-accordion" id="accordion-git">
					<div class="tool-header">
						<div class="tool-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
								<line x1="6" y1="3" x2="6" y2="15"></line>
								<circle cx="18" cy="6" r="3"></circle>
								<circle cx="6" cy="18" r="3"></circle>
								<path d="M18 9a9 9 0 0 1-9 9"></path>
							</svg>
						</div>
						<div class="tool-info">
							<div class="tool-title">Git &amp; GitHub</div>
							<div class="tool-desc">Branch, push, pull and repository tools</div>
						</div>
						<div class="tool-chevron">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
						</div>
					</div>
					<div class="tool-content">
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.stageAll}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
							Stage All Changes (git add .)
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.push}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
							Push Branch
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.pull}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
							Pull Branch
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.fetch}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2"/></svg>
							Fetch Updates
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.previewGitDiff}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="15" x2="15" y2="15"/></svg>
							Preview Staged Diff
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.currentBranch}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>
							Show Current Branch
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.repositoryInfo}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
							Repository Information
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.openRepository}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
							Open GitHub Repository
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.openBranch}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
							Open Branch on GitHub
						</button>
					</div>
				</div>

				<!-- Pull Requests -->
				<div class="tool-accordion" id="accordion-pr">
					<div class="tool-header">
						<div class="tool-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
								<circle cx="18" cy="18" r="3"></circle>
								<circle cx="6" cy="6" r="3"></circle>
								<path d="M13 6h3a2 2 0 0 1 2 2v7"></path>
								<line x1="6" y1="9" x2="6" y2="21"></line>
							</svg>
						</div>
						<div class="tool-info">
							<div class="tool-title">Pull Requests</div>
							<div class="tool-desc">Generate, copy and save PRs</div>
						</div>
						<div class="tool-chevron">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
						</div>
					</div>
					<div class="tool-content">
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.generatePullRequest}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
							Generate Pull Request
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.copyPRTitle}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
							Copy PR Title
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.copyPRDescription}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
							Copy PR Description
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.copyEntirePullRequest}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
							Copy Entire Pull Request
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.savePullRequest}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
							Save Pull Request (pull-request.md)
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.openPullRequestPage}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
							Open Compare Page on GitHub
						</button>
					</div>
				</div>

				<!-- Commit Analytics -->
				<div class="tool-accordion" id="accordion-analytics">
					<div class="tool-header">
						<div class="tool-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
								<line x1="18" y1="20" x2="18" y2="10"></line>
								<line x1="12" y1="20" x2="12" y2="4"></line>
								<line x1="6" y1="20" x2="6" y2="14"></line>
							</svg>
						</div>
						<div class="tool-info">
							<div class="tool-title">Commit Analytics</div>
							<div class="tool-desc">Statistics, activity and contributors</div>
						</div>
						<div class="tool-chevron">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
						</div>
					</div>
					<div class="tool-content">
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.searchCommitHistory}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
							Search Commit History
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.commitStatistics}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/></svg>
							Commit Statistics
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.topContributors}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
							Top Contributors
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.commitActivity}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
							Commit Activity (7 Days)
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.exportHistoryReport}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
							Export History Report
						</button>
					</div>
				</div>

				<!-- AI Settings -->
				<div class="tool-accordion" id="accordion-settings">
					<div class="tool-header">
						<div class="tool-icon">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
								<line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line>
								<line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line>
								<line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line>
								<line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line>
							</svg>
						</div>
						<div class="tool-info">
							<div class="tool-title">AI Settings</div>
							<div class="tool-desc" id="settingsDesc">Provider, model and API key</div>
						</div>
						<div class="tool-chevron">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
						</div>
					</div>
					<div class="tool-content">
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.selectProvider}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
							Switch AI Provider
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.setApiKey}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 2l-2 2m-1.5 1.5L16 7l-4 4-2-2-4 4 4 4 2-2 4-4 1.5-1.5z"/></svg>
							Set Groq API Key
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.setGeminiApiKey}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
							Set Gemini API Key
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.selectModel}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/><line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="15" x2="23" y2="15"/><line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="15" x2="4" y2="15"/></svg>
							Select Model
						</button>
						<button class="sub-item-btn" data-cmd="${COMMAND_IDS.removeApiKey}">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
							Remove Stored API Key
						</button>
					</div>
				</div>
			</div>
		</div>
	</div>

	<div class="footer-note">GitIQ • AI-Powered Source Control</div>

	<script nonce="${nonce}">
		var vscode;
		try {
			vscode = acquireVsCodeApi();
		} catch (err) {
			console.error('[GitIQ Webview] Failed to acquire VS Code API:', err);
		}

		function postMsg(data) {
			if (vscode && typeof vscode.postMessage === 'function') {
				try {
					vscode.postMessage(data);
				} catch (err) {
					console.error('[GitIQ Webview] Failed to post message:', err);
				}
			}
		}

		var detectingWatchdog = null;

		function clearWatchdog() {
			if (detectingWatchdog) {
				clearTimeout(detectingWatchdog);
				detectingWatchdog = null;
			}
		}

		function startWatchdog() {
			clearWatchdog();
			detectingWatchdog = setTimeout(function() {
				var statusDotEl = document.getElementById('statusDot');
				var statusTextEl = document.getElementById('statusText');
				var actionRow = document.getElementById('repoActionRow');
				if (statusTextEl && statusTextEl.textContent === 'Detecting repository...') {
					statusDotEl.className = 'status-dot warning';
					statusTextEl.textContent = 'Detection is taking longer than expected';
					if (actionRow) {
						actionRow.style.display = 'flex';
						actionRow.innerHTML =
							'<button class="repo-action-btn primary" data-action="retryDetection">' +
								'↻ Retry Detection' +
							'</button>' +
							'<button class="repo-action-btn" data-action="openFolder">' +
								'Open Folder' +
							'</button>';
					}
				}
			}, 7000);
		}

		function retryDetection() {
			var statusDotEl = document.getElementById('statusDot');
			var statusTextEl = document.getElementById('statusText');
			var actionRow = document.getElementById('repoActionRow');
			var repoRootPathEl = document.getElementById('repoRootPath');
			if (statusDotEl) statusDotEl.className = 'status-dot loading';
			if (statusTextEl) statusTextEl.textContent = 'Detecting repository...';
			if (actionRow) {
				actionRow.style.display = 'none';
				actionRow.innerHTML = '';
			}
			if (repoRootPathEl) repoRootPathEl.style.display = 'none';
			startWatchdog();
			postMsg({ command: 'refresh' });
		}

		function openFolder() {
			postMsg({ command: 'openFolder' });
		}

		function initGit() {
			var statusDotEl = document.getElementById('statusDot');
			var statusTextEl = document.getElementById('statusText');
			if (statusDotEl) statusDotEl.className = 'status-dot loading';
			if (statusTextEl) statusTextEl.textContent = 'Initializing Git repository...';
			postMsg({ command: 'initGit' });
		}

		function findClosest(el, selector) {
			if (!el) return null;
			if (typeof el.closest === 'function') {
				try {
					var match = el.closest(selector);
					if (match) return match;
				} catch (_) {}
			}
			var curr = el;
			while (curr && curr !== document && curr.nodeType === 1) {
				if (curr.matches && curr.matches(selector)) {
					return curr;
				}
				curr = curr.parentElement;
			}
			return null;
		}

		var commitLength = 'long';
		try {
			var savedState = vscode && typeof vscode.getState === 'function' ? vscode.getState() : null;
			if (savedState && (savedState.commitLength === 'short' || savedState.commitLength === 'long')) {
				commitLength = savedState.commitLength;
			}
		} catch (_) {}

		function applyCommitLengthUi(len) {
			commitLength = len === 'short' ? 'short' : 'long';
			var labelEl = document.getElementById('commitLengthLabel');
			if (labelEl) {
				labelEl.textContent = commitLength === 'short' ? 'Short' : 'Long';
			}
			var opts = document.querySelectorAll('.length-option');
			for (var i = 0; i < opts.length; i++) {
				var optLen = opts[i].getAttribute('data-commit-length');
				if (optLen === commitLength) {
					opts[i].classList.add('active');
				} else {
					opts[i].classList.remove('active');
				}
			}
			try {
				if (vscode && typeof vscode.setState === 'function') {
					vscode.setState({ commitLength: commitLength });
				}
			} catch (_) {}
		}

		applyCommitLengthUi(commitLength);

		function closeLengthMenu() {
			var sel = document.getElementById('commitLengthSelector');
			if (sel) sel.classList.remove('open');
		}

		function autoResizeTextarea(el) {
			if (!el) return;
			el.style.height = 'auto';
			var nextHeight = Math.min(150, Math.max(32, el.scrollHeight));
			el.style.height = nextHeight + 'px';
			var clearBtn = document.getElementById('clearCommitMsgBtn');
			if (clearBtn) {
				if (el.value.length > 0) {
					clearBtn.classList.add('visible');
				} else {
					clearBtn.classList.remove('visible');
				}
			}
		}

		var commitInput = document.getElementById('commitMessageInput');
		if (commitInput) {
			commitInput.addEventListener('input', function() {
				autoResizeTextarea(commitInput);
			});
			commitInput.addEventListener('keydown', function(e) {
				if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
					e.preventDefault();
					postMsg({ command: 'commitInline', message: commitInput.value, pushAfter: false });
				}
			});
		}

		document.addEventListener('click', function(e) {
			try {
				if (!e.target) return;

				// 0. Antigravity-style Short/Long selector menu
				var lengthOpt = findClosest(e.target, '[data-commit-length]');
				if (lengthOpt) {
					e.stopPropagation();
					var chosenLen = lengthOpt.getAttribute('data-commit-length');
					applyCommitLengthUi(chosenLen);
					closeLengthMenu();
					return;
				}
				if (findClosest(e.target, '#commitLengthBtn')) {
					e.stopPropagation();
					var lenSel = document.getElementById('commitLengthSelector');
					if (lenSel) lenSel.classList.toggle('open');
					return;
				}
				if (!findClosest(e.target, '#commitLengthSelector')) {
					closeLengthMenu();
				}

				// 1. Per-file SCM row buttons (+ stage, - unstage, discard, openFile)
				var scmBtn = findClosest(e.target, '[data-scm]');
				if (scmBtn) {
					e.stopPropagation();
					var scmCmd = scmBtn.getAttribute('data-scm');
					var filePath = scmBtn.getAttribute('data-file-path');
					var isUntracked = scmBtn.getAttribute('data-untracked') === 'true';
					if (scmCmd && filePath) {
						postMsg({ command: scmCmd, filePath: filePath, isUntracked: isUntracked });
					}
					return;
				}

				// 2. Actions with data-action attribute (must run BEFORE section collapse toggle!)
				var actionBtn = findClosest(e.target, '[data-action]');
				if (actionBtn) {
					e.stopPropagation();
					var action = actionBtn.getAttribute('data-action');
					if (action === 'openFolder') openFolder();
					else if (action === 'initGit') initGit();
					else if (action === 'retryDetection') retryDetection();
					else if (action === 'selectRepo') postMsg({ command: 'selectRepo' });
					else if (action === 'stageAll') postMsg({ command: 'stageAll' });
					else if (action === 'unstageAll') postMsg({ command: 'unstageAll' });
					else if (action === 'discardAll') postMsg({ command: 'discardAll' });
					else if (action === 'dismissReview') dismissReview();
					else if (action === 'reviewAgain') runReviewAgain();
					else if (action === 'openReport') openReport();
					return;
				}

				// 3. Action cards & buttons with data-cmd
				var cmdBtn = findClosest(e.target, '[data-cmd]');
				if (cmdBtn) {
					e.stopPropagation();
					var cmd = cmdBtn.getAttribute('data-cmd');
					if (cmd) {
						postMsg({ command: cmd });
					}
					return;
				}

				// 4. Commit / Sync / Generate buttons
				if (findClosest(e.target, '#inlineGenerateBtn')) {
					postMsg({ command: 'generateCommitInline', commitLength: commitLength });
					return;
				}
				if (findClosest(e.target, '#clearCommitMsgBtn')) {
					if (commitInput) {
						commitInput.value = '';
						autoResizeTextarea(commitInput);
						commitInput.focus();
					}
					return;
				}
				if (findClosest(e.target, '#commitBtn')) {
					postMsg({ command: 'commitInline', message: commitInput ? commitInput.value : '', pushAfter: false });
					return;
				}
				if (findClosest(e.target, '#commitPushBtn')) {
					postMsg({ command: 'commitInline', message: commitInput ? commitInput.value : '', pushAfter: true });
					return;
				}
				if (findClosest(e.target, '#syncBtn')) {
					postMsg({ command: 'syncChanges' });
					return;
				}

				// 5. Clicking a file row opens Diff
				var fileRow = findClosest(e.target, '.file-row');
				if (fileRow) {
					var fPath = fileRow.getAttribute('data-file-path');
					var isStaged = fileRow.getAttribute('data-staged') === 'true';
					var fStatus = fileRow.getAttribute('data-status') || 'M';
					if (fPath) {
						postMsg({ command: 'openFileDiff', filePath: fPath, staged: isStaged, status: fStatus });
					}
					return;
				}

				// 6. Clicking a commit row in Graph opens Commit History
				var graphRow = findClosest(e.target, '.graph-row');
				if (graphRow) {
					postMsg({ command: '${COMMAND_IDS.viewCommitHistory}' });
					return;
				}

				// 7. SCM section collapse toggle
				var secHeader = findClosest(e.target, '[data-toggle-section]');
				if (secHeader) {
					var secId = secHeader.getAttribute('data-toggle-section');
					var secEl = secId ? document.getElementById(secId) : null;
					if (secEl) secEl.classList.toggle('collapsed');
					return;
				}

				// 8. Tool accordion toggle
				var header = findClosest(e.target, '.tool-header');
				if (header) {
					var accordion = findClosest(header, '.tool-accordion');
					if (accordion) accordion.classList.toggle('open');
					return;
				}

				// 9. Code review file link & finding card toggle
				var fileLink = findClosest(e.target, '.finding-file-link');
				if (fileLink) {
					var file = fileLink.getAttribute('data-file');
					var line = parseInt(fileLink.getAttribute('data-line') || '1', 10);
					postMsg({ command: 'openFileAtLine', file: file, line: line });
					return;
				}

				var findingHeader = findClosest(e.target, '.finding-header');
				if (findingHeader) {
					var card = findClosest(findingHeader, '.finding-card');
					if (card) card.classList.toggle('open');
					return;
				}

				// 10. Header refresh & switch repo
				if (findClosest(e.target, '#refreshBtn')) {
					retryDetection();
					return;
				}
				if (findClosest(e.target, '#switchRepoBtn')) {
					postMsg({ command: 'selectRepo' });
					return;
				}
			} catch (err) {
				console.error('[GitIQ Webview] Click handling error:', err);
			}
		});

		function renderFileRow(file, isStaged) {
			var statusLabel = file.status === '?' ? 'U' : file.status;
			var statusClass = file.status === '?' ? 'Q' : file.status;
			var isUntracked = file.status === '?';
			var dirHtml = file.dirName ? '<span class="file-dir">' + escapeHtml(file.dirName) + '</span>' : '';

			var actionBtnsHtml =
				'<button type="button" class="row-btn" data-scm="openFile" data-file-path="' + escapeHtml(file.path) + '" title="Open File">' +
					'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' +
				'</button>';

			if (isStaged) {
				actionBtnsHtml +=
					'<button type="button" class="row-btn unstage-btn" data-scm="unstageFile" data-file-path="' + escapeHtml(file.path) + '" title="Unstage Changes (-)">' +
						'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="5" y1="12" x2="19" y2="12"/></svg>' +
					'</button>';
			} else {
				actionBtnsHtml +=
					'<button type="button" class="row-btn discard-btn" data-scm="discardFile" data-file-path="' + escapeHtml(file.path) + '" data-untracked="' + (isUntracked ? 'true' : 'false') + '" title="' + (isUntracked ? 'Delete Untracked File' : 'Discard Changes') + '">' +
						'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>' +
					'</button>' +
					'<button type="button" class="row-btn stage-btn" data-scm="stageFile" data-file-path="' + escapeHtml(file.path) + '" title="Stage Changes (git add)">' +
						'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M12 5v14M5 12h14"/></svg>' +
					'</button>';
			}

			return (
				'<div class="file-row" data-file-path="' + escapeHtml(file.path) + '" data-staged="' + (isStaged ? 'true' : 'false') + '" data-status="' + escapeHtml(file.status) + '" title="' + escapeHtml(file.path) + '">' +
					'<span class="file-icon">' +
						'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>' +
					'</span>' +
					'<span class="file-label">' +
						'<span class="file-name">' + escapeHtml(file.fileName) + '</span>' +
						dirHtml +
					'</span>' +
					'<span class="file-row-actions">' + actionBtnsHtml + '</span>' +
					'<span class="file-status-letter file-status-' + escapeHtml(statusClass) + '">' + escapeHtml(statusLabel) + '</span>' +
				'</div>'
			);
		}

		function renderScmLists(state) {
			var stagedFiles = Array.isArray(state.stagedFiles) ? state.stagedFiles : [];
			var unstagedFiles = Array.isArray(state.unstagedFiles) ? state.unstagedFiles : [];

			var stagedSec = document.getElementById('stagedSection');
			var stagedBadge = document.getElementById('stagedCountBadge');
			var stagedList = document.getElementById('stagedFilesList');

			if (stagedSec && stagedBadge && stagedList) {
				if (stagedFiles.length > 0) {
					stagedSec.style.display = 'block';
					stagedBadge.textContent = String(stagedFiles.length);
					stagedList.innerHTML = stagedFiles.map(function(f) { return renderFileRow(f, true); }).join('');
				} else {
					stagedSec.style.display = 'none';
					stagedBadge.textContent = '0';
					stagedList.innerHTML = '';
				}
			}

			var unstagedBadge = document.getElementById('unstagedCountBadge');
			var unstagedList = document.getElementById('unstagedFilesList');
			var stageAllBtn = document.getElementById('stageAllHeaderBtn');
			var discardAllBtn = document.getElementById('discardAllHeaderBtn');

			if (unstagedBadge && unstagedList) {
				unstagedBadge.textContent = String(unstagedFiles.length);
				if (unstagedFiles.length > 0) {
					if (stageAllBtn) stageAllBtn.style.display = 'inline-flex';
					if (discardAllBtn) discardAllBtn.style.display = 'inline-flex';
					unstagedList.innerHTML = unstagedFiles.map(function(f) { return renderFileRow(f, false); }).join('');
				} else {
					if (stageAllBtn) stageAllBtn.style.display = 'none';
					if (discardAllBtn) discardAllBtn.style.display = 'none';
					unstagedList.innerHTML = '<div class="clean-tree-note"><span>Working tree clean</span></div>';
				}
			}

			// Update Sync button
			var syncBtn = document.getElementById('syncBtn');
			var syncLabel = document.getElementById('syncBtnLabel');
			var ahead = state.ahead || 0;
			var behind = state.behind || 0;
			if (syncBtn && syncLabel) {
				if (ahead > 0 || behind > 0) {
					syncBtn.style.display = 'inline-flex';
					var parts = [];
					if (behind > 0) parts.push(behind + '↓');
					if (ahead > 0) parts.push(ahead + '↑');
					syncLabel.textContent = 'Sync ' + parts.join(' ');
				} else if (state.hasUpstream) {
					syncBtn.style.display = 'inline-flex';
					syncLabel.textContent = 'Sync';
				} else {
					syncBtn.style.display = 'none';
				}
			}

			// Render Graph commits
			var graphList = document.getElementById('graphCommitsList');
			var commits = Array.isArray(state.recentCommits) ? state.recentCommits : [];
			if (graphList) {
				if (commits.length === 0) {
					graphList.innerHTML = '<div class="clean-tree-note"><span>No commits yet</span></div>';
				} else {
					graphList.innerHTML = commits.map(function(c) {
						return (
							'<div class="graph-row" title="' + escapeHtml(c.shortHash + ' • ' + c.author + ' • ' + c.relativeDate + '\\n' + c.subject) + '">' +
								'<span class="graph-lane"><span class="graph-dot"></span></span>' +
								'<span class="graph-subject">' + escapeHtml(c.subject) + '</span>' +
								'<span class="graph-meta">' + escapeHtml(c.shortHash) + '</span>' +
							'</div>'
						);
					}).join('');
				}
			}
		}

		window.addEventListener('message', function(event) {
			var msg = event.data;
			if (!msg) return;

			if (msg.type === 'updateRepoState' && msg.state) {
				var state = msg.state;
				var repoNameEl = document.getElementById('repoName');
				var statusDotEl = document.getElementById('statusDot');
				var statusTextEl = document.getElementById('statusText');
				var repoRootPathEl = document.getElementById('repoRootPath');
				var repoActionRowEl = document.getElementById('repoActionRow');
				var switchBtn = document.getElementById('switchRepoBtn');
				var repoCountText = document.getElementById('repoCountText');
				var scmContainer = document.getElementById('scmMainContainer');
				var graphSection = document.getElementById('graphSection');

				if (state.totalReposCount > 1 && switchBtn) {
					switchBtn.style.display = 'inline-flex';
					if (repoCountText) {
						repoCountText.textContent = 'Switch (' + state.totalReposCount + ')';
					}
				} else if (switchBtn) {
					switchBtn.style.display = 'none';
				}

				if (state.status === 'detecting') {
					startWatchdog();
					repoNameEl.textContent = state.repoName || 'Detecting...';
					statusDotEl.className = 'status-dot loading';
					statusTextEl.textContent = 'Detecting repository...';
					if (repoRootPathEl) repoRootPathEl.style.display = 'none';
					if (repoActionRowEl) {
						repoActionRowEl.style.display = 'none';
						repoActionRowEl.innerHTML = '';
					}
					if (scmContainer) scmContainer.style.display = 'none';
					if (graphSection) graphSection.style.display = 'none';
				} else if (state.status === 'detected' || state.isGitRepo) {
					clearWatchdog();
					repoNameEl.textContent = state.repoName;
					statusDotEl.className = 'status-dot';
					var branchText = state.branch || 'HEAD';
					var summary = state.statusSummary ? ' • ' + state.statusSummary : '';
					statusTextEl.textContent = branchText + summary;
					if (commitInput) {
						commitInput.placeholder = 'Message (Ctrl+Enter to commit on "' + branchText + '")';
					}
					if (repoRootPathEl && state.rootPath) {
						repoRootPathEl.style.display = 'block';
						repoRootPathEl.textContent = state.rootPath;
						repoRootPathEl.title = state.rootPath;
					} else if (repoRootPathEl) {
						repoRootPathEl.style.display = 'none';
					}
					if (repoActionRowEl) {
						repoActionRowEl.style.display = 'none';
						repoActionRowEl.innerHTML = '';
					}
					if (scmContainer) scmContainer.style.display = 'block';
					if (graphSection) graphSection.style.display = 'block';
					renderScmLists(state);
				} else if (state.status === 'no-repo') {
					clearWatchdog();
					repoNameEl.textContent = state.hasWorkspace ? 'No Git Repository' : 'No Workspace Open';
					statusDotEl.className = 'status-dot warning';
					statusTextEl.textContent = state.hasWorkspace
						? 'No Git repository found in workspace'
						: 'Open a folder to start working with Git';
					if (repoRootPathEl) repoRootPathEl.style.display = 'none';
					if (scmContainer) scmContainer.style.display = 'none';
					if (graphSection) graphSection.style.display = 'none';
					if (repoActionRowEl) {
						repoActionRowEl.style.display = 'flex';
						if (state.hasWorkspace) {
							repoActionRowEl.innerHTML =
								'<button class="repo-action-btn primary" data-action="initGit">Initialize Repository</button>' +
								'<button class="repo-action-btn" data-action="openFolder">Open Folder</button>';
						} else {
							repoActionRowEl.innerHTML =
								'<button class="repo-action-btn primary" data-action="openFolder">Open Folder</button>';
						}
					}
				} else if (state.status === 'git-unavailable') {
					clearWatchdog();
					repoNameEl.textContent = 'Git Unavailable';
					statusDotEl.className = 'status-dot warning';
					statusTextEl.textContent = state.errorMessage || 'Git CLI or VS Code Git extension is unavailable.';
					if (repoRootPathEl) repoRootPathEl.style.display = 'none';
					if (scmContainer) scmContainer.style.display = 'none';
					if (graphSection) graphSection.style.display = 'none';
					if (repoActionRowEl) {
						repoActionRowEl.style.display = 'flex';
						repoActionRowEl.innerHTML =
							'<button class="repo-action-btn primary" data-action="retryDetection">↻ Retry Detection</button>';
					}
				} else if (state.status === 'detection-failed') {
					clearWatchdog();
					repoNameEl.textContent = 'Detection Error';
					statusDotEl.className = 'status-dot error';
					statusTextEl.textContent = state.errorMessage || 'Repository detection failed.';
					if (repoRootPathEl) repoRootPathEl.style.display = 'none';
					if (scmContainer) scmContainer.style.display = 'none';
					if (graphSection) graphSection.style.display = 'none';
					if (repoActionRowEl) {
						repoActionRowEl.style.display = 'flex';
						repoActionRowEl.innerHTML =
							'<button class="repo-action-btn primary" data-action="retryDetection">↻ Retry Detection</button>';
					}
				}

				if (state.activeProvider) {
					var descEl = document.getElementById('settingsDesc');
					if (descEl) {
						descEl.textContent = 'Active: ' + state.activeProvider.toUpperCase();
					}
				}
			} else if (msg.type === 'setCommitMessage') {
				if (commitInput) {
					commitInput.value = msg.message || '';
					autoResizeTextarea(commitInput);
					commitInput.focus();
				}
			} else if (msg.type === 'commitSuccess') {
				if (commitInput) {
					commitInput.value = '';
					autoResizeTextarea(commitInput);
				}
			} else if (msg.type === 'generateInlineState') {
				var genBtn = document.getElementById('inlineGenerateBtn');
				var genLabel = document.getElementById('inlineGenerateLabel');
				if (genBtn && genLabel) {
					genBtn.disabled = Boolean(msg.loading);
					genLabel.textContent = msg.loading ? 'Thinking...' : 'Generate';
				}
			} else if (msg.type === 'scmFeedback') {
				var fb = document.getElementById('scmFeedback');
				if (fb) {
					if (msg.level === 'clear' || !msg.text) {
						fb.className = 'scm-feedback';
						fb.textContent = '';
					} else {
						fb.className = 'scm-feedback show ' + (msg.level || 'info');
						fb.textContent = msg.text;
					}
				}
			} else if (msg.type === 'codeReviewState' && msg.state) {
				renderCodeReviewState(msg.state);
			}
		});

		startWatchdog();
		postMsg({ command: 'webviewReady' });

		function renderCodeReviewState(state) {
			var panel = document.getElementById('codeReviewPanel');
			if (!panel) return;

			if (state.status === 'loading') {
				panel.style.display = 'flex';
				panel.innerHTML =
					'<div class="review-header-row">' +
						'<div class="review-header-title">' +
							'<div class="spinner"></div> AI Code Review' +
						'</div>' +
						'<div class="review-target-badge">' + escapeHtml(state.targetLabel || 'Analyzing...') + '</div>' +
					'</div>' +
					'<div class="review-summary-text">' +
						'Inspecting diff changes for security, bugs, logic, and performance issues...' +
					'</div>';
			} else if (state.status === 'success' && state.result) {
				var r = state.result;
				var sum = r.summary;
				panel.style.display = 'flex';

				var findingsHtml = '';
				if (r.findings.length === 0) {
					findingsHtml =
						'<div style="padding: 12px; text-align: center; color: var(--accent-green); font-size: 12px;">' +
							'✓ No issues detected in ' + escapeHtml(sum.targetLabel) + '!' +
						'</div>';
				} else {
					findingsHtml = r.findings.map(function(f) {
						var sevClass = (f.severity || 'Medium').toLowerCase();
						var lineText = f.line ? (f.endLine && f.endLine !== f.line ? ':' + f.line + '-' + f.endLine : ':' + f.line) : '';
						var locText = escapeHtml(f.file) + lineText;

						var detailsHtml =
							'<div class="finding-detail-section">' +
								'<div class="finding-detail-label">Problem</div>' +
								'<div>' + escapeHtml(f.explanation) + '</div>' +
							'</div>' +
							'<div class="finding-detail-section">' +
								'<div class="finding-detail-label">Why it matters</div>' +
								'<div>' + escapeHtml(f.impact) + '</div>' +
							'</div>' +
							'<div class="finding-detail-section">' +
								'<div class="finding-detail-label">Recommended Fix</div>' +
								'<div>' + escapeHtml(f.recommendation) + '</div>' +
							'</div>';

						if (f.codeSuggestion) {
							detailsHtml +=
								'<div class="finding-detail-section">' +
									'<div class="finding-detail-label">Suggested Code</div>' +
									'<div class="finding-code-block">' + escapeHtml(f.codeSuggestion) + '</div>' +
								'</div>';
						}
						return (
							'<div class="finding-card" id="' + f.id + '">' +
								'<div class="finding-header">' +
									'<div class="finding-title-row">' +
										'<span class="finding-title">' + escapeHtml(f.title) + '</span>' +
										'<span class="severity-pill ' + sevClass + '">' + escapeHtml(f.severity) + '</span>' +
									'</div>' +
									'<div class="finding-meta">' +
										'<span class="finding-file-link" data-file="' + escapeHtml(f.file) + '" data-line="' + (f.line || 1) + '">' +
											'📄 ' + locText +
										'</span>' +
										'<span>•</span>' +
										'<span>' + escapeHtml(f.category) + '</span>' +
										(f.confidence === 'Uncertain' ? '<span>• <i>(Uncertain)</i></span>' : '') +
									'</div>' +
								'</div>' +
								'<div class="finding-details">' +
									detailsHtml +
								'</div>' +
							'</div>'
						);
					}).join('');
				}

				panel.innerHTML =
					'<div class="review-header-row">' +
						'<div class="review-header-title">' +
							'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>' +
							' Review Results' +
						'</div>' +
						'<div style="display: flex; align-items: center; gap: 6px;">' +
							'<div class="review-target-badge">' + escapeHtml(sum.targetLabel) + '</div>' +
							'<button class="review-dismiss-btn" data-action="dismissReview">✕</button>' +
						'</div>' +
					'</div>' +
					'<div class="severity-counts">' +
						'<span class="severity-pill critical">Critical: ' + sum.criticalCount + '</span>' +
						'<span class="severity-pill high">High: ' + sum.highCount + '</span>' +
						'<span class="severity-pill medium">Medium: ' + sum.mediumCount + '</span>' +
						'<span class="severity-pill low">Low: ' + sum.lowCount + '</span>' +
					'</div>' +
					'<div class="review-summary-text">' + escapeHtml(sum.overallSummary) + '</div>' +
					'<div class="findings-list">' +
						findingsHtml +
					'</div>' +
					'<div class="review-actions-row">' +
						'<button class="review-btn" data-action="reviewAgain">↻ Re-run</button>' +
						'<button class="review-btn primary" data-action="openReport">Open Report</button>' +
					'</div>';
			} else if (state.status === 'empty') {
				panel.style.display = 'flex';
				panel.innerHTML =
					'<div class="review-header-row">' +
						'<div class="review-header-title">AI Code Review</div>' +
						'<button class="review-dismiss-btn" data-action="dismissReview">✕</button>' +
					'</div>' +
					'<div class="review-summary-text">' +
						escapeHtml(state.message || 'No reviewable changes found in repository.') +
					'</div>' +
					'<div class="review-actions-row">' +
						'<button class="review-btn primary" data-action="reviewAgain">Check Again</button>' +
					'</div>';
			} else if (state.status === 'error') {
				panel.style.display = 'flex';
				panel.innerHTML =
					'<div class="review-header-row">' +
						'<div class="review-header-title" style="color: #ff7b72;">Review Failed</div>' +
						'<button class="review-dismiss-btn" data-action="dismissReview">✕</button>' +
					'</div>' +
					'<div class="review-summary-text" style="border-left-color: #ff7b72;">' +
						escapeHtml(state.error || 'Unknown error occurred.') +
					'</div>' +
					'<div class="review-actions-row">' +
						'<button class="review-btn primary" data-action="reviewAgain">Retry</button>' +
						'<button class="review-btn" data-action="dismissReview">Dismiss</button>' +
					'</div>';
			}
		}

		function runReviewAgain() {
			postMsg({ command: '${COMMAND_IDS.aiCodeReview}' });
		}

		function openReport() {
			postMsg({ command: 'gitIQ.showCodeReviewReport' });
		}

		function dismissReview() {
			var panel = document.getElementById('codeReviewPanel');
			if (panel) panel.style.display = 'none';
		}

		function escapeHtml(text) {
			if (!text) return '';
			return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
		}
	</script>
</body>
</html>`;
	}
}

function escapeHtmlServer(text: string): string {
	return String(text)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function getNonce(): string {
	let text = '';
	const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	for (let i = 0; i < 32; i++) {
		text += possible.charAt(Math.floor(Math.random() * possible.length));
	}
	return text;
}
