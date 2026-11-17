import * as vscode from 'vscode';
import type { GitService } from '../services/gitService';
import type { LoggerService } from '../services/loggerService';
import { COMMAND_IDS } from '../utils/constants';

/**
 * Registers the command that stages all modified, added, and deleted files (`git add -A`).
 */
export function registerStageAllCommand(
	context: vscode.ExtensionContext,
	gitService: GitService,
	logger?: LoggerService
): void {
	const stageAllCommand = vscode.commands.registerCommand(
		COMMAND_IDS.stageAll,
		async (): Promise<boolean> => {
			const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

			if (!workspaceFolder) {
				logger?.warn('Stage All command executed without an open workspace.');
				void vscode.window.showWarningMessage('Please open a project folder first.');
				return false;
			}

			const workspacePath = workspaceFolder.uri.fsPath;

			try {
				logger?.info(`Executing GitIQ: Stage All Changes (git add .) in ${workspacePath}...`);

				await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: '$(loading~spin) Staging all changes (git add .)...',
						cancellable: false
					},
					async () => {
						await gitService.stageAll(workspacePath);
					}
				);

				logger?.info('All changes staged successfully.');
				void vscode.window.showInformationMessage('✓ All changes staged successfully (git add .)');

				// Trigger sidebar dashboard refresh to update staged counts immediately
				void vscode.commands.executeCommand(COMMAND_IDS.refreshSidebar);
				return true;
			} catch (error: unknown) {
				const details = error instanceof Error ? error.message : String(error);
				logger?.error(`Failed to stage changes: ${details}`, error);
				void vscode.window.showErrorMessage(`Failed to stage changes: ${details}`);
				return false;
			}
		}
	);

	context.subscriptions.push(stageAllCommand);
}
