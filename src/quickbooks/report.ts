/** Flatten QuickBooks' nested report JSON into plain rows. */

export interface FlatReport {
  columns: string[];
  /** Each row says which section it is in and whether it is a line or a subtotal. */
  rows: { section: string; kind: 'line' | 'total'; values: string[] }[];
}

interface ReportRow {
  ColData?: { value?: string }[];
  Header?: { ColData?: { value?: string }[] };
  Rows?: { Row?: ReportRow[] };
  Summary?: { ColData?: { value?: string }[] };
}

export function flattenReport(report: Record<string, any>): FlatReport {
  const columns = (report.Columns?.Column ?? []).map((c: { ColTitle?: string; ColType?: string }) => c.ColTitle || c.ColType || '');
  const rows: FlatReport['rows'] = [];
  const walk = (list: ReportRow[] | undefined, section: string[]) => {
    for (const row of list ?? []) {
      if (row.ColData) rows.push({ section: section.join(' / '), kind: 'line', values: row.ColData.map((c) => c.value ?? '') });
      const header = row.Header?.ColData?.map((c) => c.value ?? '') ?? [];
      const path = header[0] ? [...section, header[0]] : section;
      // An account with sub-accounts can also have entries of its own. QuickBooks puts that amount in the header.
      if (header.slice(1).some(Boolean)) rows.push({ section: path.join(' / '), kind: 'line', values: header });
      walk(row.Rows?.Row, path);
      if (row.Summary?.ColData) {
        rows.push({ section: path.join(' / '), kind: 'total', values: row.Summary.ColData.map((c) => c.value ?? '') });
      }
    }
  };
  walk(report.Rows?.Row, []);
  return { columns, rows };
}
