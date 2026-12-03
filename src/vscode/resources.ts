import * as path from 'node:path';
import * as vscode from 'vscode';

import type { ModuleDef } from '../core/ast';
import { buildHierarchy } from '../core/hierarchy';
import type { TopCandidate } from '../core/index';
import {
  collectRegisterDetailReport,
  collectResourceReport,
  renderRegisterDetailCsv,
  renderResourceCsv,
} from '../core/resources';
import type { RegisterDetailReport, ResourceReport } from '../core/resources';
import type { IndexService } from './indexService';
import { selectionAt } from './providers';

interface TopPick extends vscode.QuickPickItem {
  candidate: TopCandidate;
}

interface ResourceTarget {
  def: ModuleDef;
  file: string;
}

async function resolveTarget(svc: IndexService): Promise<ResourceTarget | undefined> {
  await svc.ensureReady();
  const editor = vscode.window.activeTextEditor;
  const selection = editor ? selectionAt(svc, editor.document, editor.selection.active) : undefined;
  if (selection) {
    return { def: selection.mod, file: selection.file };
  }

  const tops = svc.index.tops(svc.config.topModules);
  if (!tops.length) {
    void vscode.window.showInformationMessage('HDL: no modules found in this workspace.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick<TopPick>(
    tops.map((candidate) => ({
      label: candidate.name,
      description: candidate.reason === 'explicit' ? 'configured top' : 'never instantiated',
      detail: `${candidate.def.kind} in ${svc.relFile(candidate.def.file)}`,
      candidate,
    })),
    {
      title: 'HDL: resource statistics for which module?',
      placeHolder: 'Root module of the report',
    },
  );
  return picked ? { def: picked.candidate.def, file: picked.candidate.def.file } : undefined;
}

function folderFor(target: ResourceTarget): vscode.Uri {
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
  return workspace ?? vscode.Uri.file(path.dirname(target.file));
}

type ExportMode = 'summary' | 'details';

async function exportResourceCsv(svc: IndexService, mode: ExportMode): Promise<void> {
  const target = await resolveTarget(svc);
  if (!target) {
    return;
  }
  const built = buildHierarchy(
    svc.index,
    target.def.name,
    { maxDepth: svc.config.maxDepth, maxInstances: svc.config.maxInstances },
    target.file,
  );
  if (!built) {
    void vscode.window.showErrorMessage(`HDL: could not build a hierarchy for ${target.def.name}.`);
    return;
  }
  const displayFile = (file: string): string => svc.relFile(file);
  let report: ResourceReport | RegisterDetailReport;
  let csv: string;
  if (mode === 'details') {
    report = collectRegisterDetailReport(svc.index, built.root);
    csv = renderRegisterDetailCsv(report, { displayFile });
  } else {
    report = collectResourceReport(svc.index, built.root);
    csv = renderResourceCsv(report, { displayFile });
  }
  const noun = mode === 'details' ? 'register details' : 'resource statistics';
  const stem = mode === 'details' ? 'registers' : 'resources';
  const destination = await vscode.window.showSaveDialog({
    title: `HDL: save ${noun} for ${target.def.name}`,
    defaultUri: vscode.Uri.joinPath(folderFor(target), `${target.def.name}-${stem}.csv`),
    filters: { 'CSV file': ['csv'] },
    saveLabel: 'Save CSV',
  });
  if (!destination) {
    return;
  }
  await vscode.workspace.fs.writeFile(destination, Buffer.from(csv, 'utf8'));

  const totals = report.totals;
  const notes: string[] = [];
  if (report.missingModules.length) {
    notes.push(`${report.missingModules.length} missing module(s): ${report.missingModules.join(', ')}`);
  }
  if (report.truncated) {
    notes.push('hierarchy truncated by the configured depth/instance limit');
  }
  if (report.hasCycles) {
    notes.push('recursive instantiation stopped at a cycle');
  }
  const suffix = notes.length ? ` - ${notes.join('; ')}` : '';
  void vscode.window.showInformationMessage(
    `HDL: wrote ${svc.relFile(destination.fsPath)} · ${totals.registers} registers, ${totals.bits} bits including submodules${suffix}`,
  );
}

export async function exportResourceStats(svc: IndexService): Promise<void> {
  await exportResourceCsv(svc, 'summary');
}

export async function exportRegisterDetails(svc: IndexService): Promise<void> {
  await exportResourceCsv(svc, 'details');
}
