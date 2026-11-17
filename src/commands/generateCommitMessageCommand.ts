import * as vscode from 'vscode';
import type { CommitMessageService } from '../services/commitMessageService';
import type { GitService } from '../services/gitService';
import type { LoggerService } from '../services/loggerService';
import { COMMAND_IDS } from '../utils/constants';
import {
	ConfigurationError,
	GitCommitError,
	InvalidCommitMessageError,
	NoStagedChangesError,
	NotGitRepositoryError,
	ProviderAuthenticationError,
	ProviderError,
	ProviderNetworkError,
	ProviderPayloadTooLargeError,
	ProviderRateLimitError,
	ProviderTimeoutError
} from '../utils/errors';

/**
 * Safely populates VS Code's native Source Control input box with the multi-line commit message.
 */
async function setScmInputBox(message: string): Promise<boolean> {
	try {
		const gitExtension = vscode.extensions.getExtension<{ getAPI(version: number): { repositories: Array<{ inputBox: { value: string } }> } }>('vscode.git');
		if (gitExtension) {
			if (!gitExtension.isActive) {
				await gitExtension.activate();
			}
			const api = gitExtension.exports?.getAPI?.(1);
			if (api && api.repositories && api.repositories.length > 0) {
				api.repositories[0].inputBox.value = message;
				return true;
			}
		}
	} catch {
		// Ignore if VS Code Git extension is not loaded
	}
	return false;
}

/**
 * Registers the user-facing generation workflow. Business concerns remain in
 * CommitMessageService; this command is limited to workspace and UI orchestration.
 */
export function registerGenerateCommitMessageCommand(
	context: vscode.ExtensionContext,
	commitMessageService: CommitMessageService,
	logger?: LoggerService,
	gitService?: GitService
): void {
	const generateCommitMessageCommand = vscode.commands.registerCommand(
		COMMAND_IDS.generateCommitMessage,
		async (): Promise<string | undefined> => {
			const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

			if (!workspaceFolder) {
				logger?.warn('Generate Commit Message command executed without an open workspace.');
				void vscode.window.showWarningMessage('Please open a project.');
				return undefined;
			}

			try {
				logger?.info('Executing GitIQ: Generate Commit Message command...');
				const workspacePath = workspaceFolder.uri.fsPath;

				// 1. Proactive staging check if GitService is provided
				if (gitService) {
					const counts = await gitService.getStatusCounts(workspacePath);
					if (counts.stagedCount === 0) {
						if (counts.uncommittedCount > 0) {
							const choice = await vscode.window.showInformationMessage(
								`No staged changes found (${counts.uncommittedCount} unstaged files detected). Would you like to stage all changes (git add .) and continue?`,
								'Stage All & Continue',
								'Cancel'
							);

							if (choice === 'Stage All & Continue') {
								await gitService.stageAll(workspacePath);
								void vscode.commands.executeCommand(COMMAND_IDS.refreshSidebar);
							} else {
								logger?.info('User canceled staging unstaged changes.');
								return undefined;
							}
						} else {
							void vscode.window.showWarningMessage('No changes detected in repository to commit.');
							return undefined;
						}
					}
				}

				const result = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: '$(loading~spin) Analyzing staged changes and generating commit message...',
						cancellable: false
					},
					() => commitMessageService.generateCommitMessage(workspacePath)
				);

				if (result.isTruncated) {
					void vscode.window.showWarningMessage(
						'Large staged changes detected. Only the most relevant diff was analyzed.'
					);
				}

				const fullMessage = result.message.body
					? `${result.message.subject}\n\n${result.message.body}`
					: result.message.subject;

				// Immediately populate VS Code Source Control input box so it is visible in the SCM panel
				void setScmInputBox(fullMessage);

				const action = await vscode.window.showInformationMessage(
					`GitIQ Generated Commit:\n${result.message.subject}`,
					{
						modal: false,
						detail: result.message.body ? `\nDetails:\n${result.message.body}` : undefined
					},
					'Commit Now',
					'Edit in Source Control',
					'Edit Subject'
				);

				if (!action) {
					logger?.info('User dismissed commit dialog. Commit message retained in SCM input box.');
					return fullMessage;
				}

				if (action === 'Commit Now') {
					await commitMessageService.commit(workspaceFolder.uri.fsPath, fullMessage);
					logger?.info(`Commit completed successfully: "${fullMessage}"`);
					void vscode.window.showInformationMessage('✓ Commit created successfully.');
					void vscode.commands.executeCommand(COMMAND_IDS.refreshSidebar);
					return fullMessage;
				}

				if (action === 'Edit in Source Control') {
					await vscode.commands.executeCommand('workbench.view.scm');
					void vscode.window.showInformationMessage('Commit message placed in Source Control view. Press Ctrl+Enter to commit.');
					return fullMessage;
				}

				if (action === 'Edit Subject') {
					const userInput = await vscode.window.showInputBox({
						title: 'GitIQ',
						prompt: 'Edit the commit subject line',
						value: result.message.subject,
						ignoreFocusOut: true
					});

					if (userInput === undefined) {
						logger?.info('User canceled commit subject edit.');
						return undefined;
					}

					const trimmedSubject = userInput.trim();
					if (!trimmedSubject) {
						logger?.warn('User provided an empty commit message subject.');
						void vscode.window.showWarningMessage('Commit message cannot be empty.');
						return undefined;
					}

					const finalMessage = result.message.body
						? `${trimmedSubject}\n\n${result.message.body}`
						: trimmedSubject;

					void setScmInputBox(finalMessage);
					await commitMessageService.commit(workspaceFolder.uri.fsPath, finalMessage);
					logger?.info(`Commit completed successfully: "${finalMessage}"`);
					void vscode.window.showInformationMessage('✓ Commit created successfully.');
					void vscode.commands.executeCommand(COMMAND_IDS.refreshSidebar);
					return finalMessage;
				}

				return fullMessage;
			} catch (error: unknown) {
				reportDevelopmentError(error, logger);
				showGenerationError(error);
				return undefined;
			}
		}
	);

	context.subscriptions.push(generateCommitMessageCommand);
}

/**
 * Emits complete development diagnostics before the user-friendly message is shown.
 */
function reportDevelopmentError(error: unknown, logger?: LoggerService): void {
	const originalError = getOriginalError(error);
	const httpStatus = getErrorProperty(originalError, 'status');
	const responseBody = getErrorProperty(originalError, 'error');
	const stack = originalError instanceof Error ? originalError.stack : undefined;
	const message = originalError instanceof Error ? originalError.message : String(originalError);

	logger?.error(`Generate Commit Message command error: ${message}`, error);

	console.error('[CommitPilot AI] Generate Commit Message failed', {
		originalError,
		stack,
		httpStatus,
		groqResponseBody: responseBody,
		missingApiKey: error instanceof ProviderAuthenticationError,
		invalidJson: originalError instanceof SyntaxError,
		sdkErrorName: originalError instanceof Error ? originalError.name : typeof originalError
	});
}

/** Returns the Groq SDK error preserved by GroqProvider, or the received error itself. */
function getOriginalError(error: unknown): unknown {
	if (error instanceof Error && error.cause !== undefined) {
		return error.cause;
	}
	return error;
}

/** Safely reads optional properties from SDK errors without relying on their concrete class. */
function getErrorProperty(error: unknown, property: string): unknown {
	if (!error || typeof error !== 'object') {
		return undefined;
	}
	return Reflect.get(error, property);
}

/** Maps typed domain failures to distinct, clear, non-technical user messages. */
function showGenerationError(error: unknown): void {
	if (error instanceof NotGitRepositoryError) {
		void vscode.window.showWarningMessage('Git repository not found. Please open a Git project folder.');
		return;
	}

	if (error instanceof NoStagedChangesError) {
		void vscode.window.showInformationMessage(
			'No staged files found. Please stage files using "git add" before generating a commit message.'
		);
		return;
	}

	if (error instanceof GitCommitError) {
		void vscode.window.showErrorMessage(error.message);
		return;
	}

	if (error instanceof ConfigurationError || error instanceof ProviderAuthenticationError) {
		const msg = error.message || 'API key missing or invalid. Please check your AI provider configuration in Settings.';
		void vscode.window.showErrorMessage(msg);
		return;
	}

	if (error instanceof ProviderTimeoutError) {
		const msg = error.message || 'AI request timed out. Please check your connection and try again.';
		void vscode.window.showErrorMessage(msg);
		return;
	}

	if (error instanceof ProviderNetworkError) {
		void vscode.window.showErrorMessage('Network unavailable. Please check your internet connection.');
		return;
	}

	if (error instanceof ProviderRateLimitError) {
		const msg = error.message || 'Rate limit or quota exceeded. Please wait a moment before trying again.';
		void vscode.window.showErrorMessage(msg);
		return;
	}

	if (error instanceof ProviderPayloadTooLargeError) {
		void vscode.window.showErrorMessage('Token limit exceeded. Staged changes are too large for the AI model.');
		return;
	}

	if (error instanceof InvalidCommitMessageError) {
		void vscode.window.showErrorMessage(error.message);
		return;
	}

	if (error instanceof ProviderError) {
		void vscode.window.showErrorMessage(error.message || 'AI commit generation failed. Check the Output window for details.');
		return;
	}

	const fallbackMessage = error instanceof Error ? error.message : 'Unable to generate a commit message. Please try again.';
	void vscode.window.showErrorMessage(fallbackMessage);
}
