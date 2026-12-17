import { URLSearchParams } from 'node:url';
import * as vscode from 'vscode';
import type { GitService } from '../services/gitService';

/**
 * Provides read-only file contents from Git refs (HEAD, INDEX, or empty)
 * so Source Control file clicks can open side-by-side VS Code diffs.
 */
export class GitFileRefProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
	public static readonly scheme = 'gitiq-git-ref';

	private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
	public readonly onDidChange = this.changeEmitter.event;

	public constructor(private readonly gitService: GitService) {}

	public register(context: vscode.ExtensionContext): void {
		context.subscriptions.push(
			vscode.workspace.registerTextDocumentContentProvider(GitFileRefProvider.scheme, this),
			this
		);
	}

	public static buildUri(workspacePath: string, ref: 'HEAD' | 'INDEX' | 'EMPTY', filePath: string): vscode.Uri {
		const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
		const params = new URLSearchParams({
			repo: workspacePath,
			ref
		});
		return vscode.Uri.from({
			scheme: GitFileRefProvider.scheme,
			path: `/${normalizedPath}`,
			query: params.toString()
		});
	}

	public refreshUri(uri: vscode.Uri): void {
		this.changeEmitter.fire(uri);
	}

	public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const params = new URLSearchParams(uri.query);
		const ref = params.get('ref');
		const repo = params.get('repo');
		const relativePath = uri.path.replace(/^\/+/, '');

		if (!repo || !relativePath || ref === 'EMPTY') {
			return '';
		}

		if (ref === 'HEAD' || ref === 'INDEX') {
			return this.gitService.getFileContentAtRef(repo, ref, relativePath);
		}

		return '';
	}

	public dispose(): void {
		this.changeEmitter.dispose();
	}
}
