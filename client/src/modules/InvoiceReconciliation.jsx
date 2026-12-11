import { useEffect, useMemo, useState } from 'react';
import api from '../api';
import { Button, Card, Input, Tabs } from '../components/ui';
import './InvoiceReconciliation.css';

const STATUS_LABELS = {
  matched: 'Invoice found',
  missing: 'Invoice missing',
  'potential-duplicate': 'Potential duplicate',
  'amount-mismatch': 'Amount mismatch',
  'customer-not-found': 'Customer not found',
  'customer-name-mismatch': 'Customer name mismatch',
  'invalid-row': 'Incomplete row',
  'verification-error': 'Could not verify',
};

const MAX_UPLOAD_FILES = 20;

function escapeCsv(value) {
  let text = value == null ? '' : String(value);
  if (/^\s*[=+\-@]/.test(text)) text = `'${text}`;
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export default function InvoiceReconciliation() {
  const [files, setFiles] = useState([]);
  const [jobId, setJobId] = useState('');
  const [status, setStatus] = useState('idle');
  const [results, setResults] = useState([]);
  const [summary, setSummary] = useState({});
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [filter, setFilter] = useState('attention');
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!jobId || status !== 'running') return undefined;
    let active = true;
    const poll = async () => {
      try {
        const response = await api.get(`/api/invoice-reconciliation/results/${jobId}`);
        if (!active) return;
        const data = response.data;
        setProgress({ done: data.done || 0, total: data.total || 0 });
        if (data.status === 'done') {
          setResults(data.results || []);
          setSummary(data.summary || {});
          setStatus('done');
        } else if (data.status === 'error') {
          setError(data.error || 'The reconciliation could not be completed.');
          setStatus('error');
        }
      } catch (e) {
        if (active) {
          setError(e.response?.data?.error || e.message || 'Could not retrieve reconciliation results.');
          setStatus('error');
        }
      }
    };
    poll();
    const timer = window.setInterval(poll, 1500);
    return () => { active = false; window.clearInterval(timer); };
  }, [jobId, status]);

  const counts = useMemo(() => results.reduce((out, row) => {
    out[row.status] = (out[row.status] || 0) + 1;
    return out;
  }, {}), [results]);
  const attentionCount = useMemo(() => results.filter(row =>
    row.status !== 'matched' || row.outlier || row.uploadDuplicate
  ).length, [results]);

  const visibleRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return results.filter(row => {
      if (filter === 'attention' && row.status === 'matched' && !row.outlier && !row.uploadDuplicate) return false;
      if (filter !== 'all' && filter !== 'attention' && row.status !== filter) return false;
      return !query || [
        row.fileName, row.customerName, row.customerNumber, row.invoiceDate,
        row.invoiceId, row.chargeOverCompany, row.message,
      ].some(value => String(value || '').toLowerCase().includes(query));
    });
  }, [results, filter, search]);

  function addFiles(selectedFiles) {
    const selected = Array.from(selectedFiles || []);
    const invalid = selected.find(file => !/\.csv$/i.test(file.name));
    if (invalid) {
      setError(`${invalid.name} is not a CSV file. Choose .csv files only.`);
      return;
    }
    const merged = [...files];
    for (const file of selected) {
      const alreadyAdded = merged.some(existing =>
        existing.name === file.name &&
        existing.size === file.size &&
        existing.lastModified === file.lastModified
      );
      if (!alreadyAdded) merged.push(file);
    }
    if (merged.length > MAX_UPLOAD_FILES) {
      setError(`You can add up to ${MAX_UPLOAD_FILES} files to a review.`);
      return;
    }
    setFiles(merged);
    setError('');
  }

  function removeFile(fileToRemove) {
    setFiles(previous => previous.filter(file => file !== fileToRemove));
  }

  async function runReview() {
    if (!files.length) {
      setError('Choose at least one CSV file.');
      return;
    }
    setError('');
    setResults([]);
    setSummary({});
    setProgress({ done: 0, total: 0 });
    setStatus('running');
    const body = new FormData();
    files.forEach(file => body.append('files', file));
    try {
      const response = await api.post('/api/invoice-reconciliation/run', body, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setJobId(response.data.jobId);
    } catch (e) {
      setError(e.response?.data?.error || e.message || 'Could not start the review.');
      setStatus('error');
    }
  }

  function reset() {
    setFiles([]);
    setJobId('');
    setStatus('idle');
    setResults([]);
    setSummary({});
    setProgress({ done: 0, total: 0 });
    setError('');
    setFilter('attention');
    setSearch('');
  }

  function exportResults() {
    const headers = [
      'Status', 'Message', 'File', 'CSV row', 'Customer number', 'Customer name',
      'ChargeOver company', 'Tenant', 'Invoice date', 'CSV amount', 'Invoice ID',
      'ChargeOver amount', 'Invoice status',
    ];
    const rows = results.map(row => [
      STATUS_LABELS[row.status] || row.status, row.message, row.fileName, row.rowNumber,
      row.customerNumber, row.customerName, row.chargeOverCompany, row.tenant,
      row.invoiceDate, row.amount, row.invoiceId, row.invoiceAmount, row.invoiceStatus,
    ]);
    const csv = [headers, ...rows].map(row => row.map(escapeCsv).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'invoice-reconciliation.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="ir-root">
      <header className="ir-header">
        <div>
          <div className="ir-eyebrow">Billing · Read-only review</div>
          <h1>Invoice Reconciliation</h1>
          <p>Compare monthly CSVs with ChargeOver and surface missing invoices, possible duplicates, and exceptions.</p>
        </div>
        {status === 'done' && (
          <div className="ir-actions">
            <Button variant="ghost" onClick={reset}>New review</Button>
            <Button variant="primary" onClick={exportResults}>Export results</Button>
          </div>
        )}
      </header>

      <div className="ir-notice" role="note">
        This review never creates, edits, sends, or charges invoices. A missing invoice is reported for follow-up only.
      </div>

      {error && <div className="ir-error" role="alert">{error}</div>}

      {status === 'idle' || status === 'error' ? (
        <Card pad>
          <label className="ir-file-label" htmlFor="ir-files">Add monthly CSV files</label>
          <p className="ir-help">
            Select several files at once, add more in another selection, or drag them here. The original billing CSVs are reviewed as-is. Files are held in memory and not saved.
          </p>
          <div
            className={`ir-drop${dragOver ? ' ir-drop--active' : ''}`}
            onDragOver={event => { event.preventDefault(); setDragOver(true); }}
            onDragLeave={event => {
              if (!event.currentTarget.contains(event.relatedTarget)) setDragOver(false);
            }}
            onDrop={event => {
              event.preventDefault();
              setDragOver(false);
              addFiles(event.dataTransfer.files);
            }}
          >
            <Input
              id="ir-files"
              type="file"
              accept=".csv,text/csv"
              multiple
              onChange={event => {
                addFiles(event.target.files);
                event.target.value = '';
              }}
            />
            <div className="ir-drop-caption">Choose CSV files or drag and drop them here</div>
            <div className="ir-drop-subcaption">Up to {MAX_UPLOAD_FILES} files per review</div>
          </div>
          {files.length > 0 && (
            <div className="ir-file-list">
              <div className="ir-file-list-head">
                <strong>{files.length} {files.length === 1 ? 'file' : 'files'} ready</strong>
                <Button variant="ghost" onClick={() => setFiles([])}>Clear all</Button>
              </div>
              <ul>
                {files.map(file => (
                  <li key={`${file.name}-${file.size}-${file.lastModified}`}>
                    <span>{file.name}</span>
                    <Button variant="ghost" onClick={() => removeFile(file)} aria-label={`Remove ${file.name}`}>Remove</Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="ir-upload-actions">
            <Button variant="primary" disabled={!files.length} onClick={runReview}>Review invoices</Button>
          </div>
        </Card>
      ) : status === 'running' ? (
        <Card pad>
          <div className="ir-running"><span className="spinner" /> Checking customers and invoices in ChargeOver…</div>
          <p className="ir-help">
            {progress.total ? `Checked ${progress.done} of ${progress.total} customer accounts.` : 'Loading both ChargeOver customer lists…'}
            {' '}Do not upload the same batch again while it is running.
          </p>
        </Card>
      ) : (
        <>
          <div className="ir-summary">
            <SummaryTile label="Rows reviewed" value={summary.total || results.length} />
            <SummaryTile label="Invoice found" value={counts.matched || 0} tone="good" />
            <SummaryTile label="Needs review" value={attentionCount} tone="warn" />
            <SummaryTile label="Outlier amounts" value={summary.outliers || 0} tone="warn" />
          </div>
          <Card pad>
            <div className="ir-toolbar">
              <Tabs
                value={filter}
                onChange={setFilter}
                tabs={[
                  { id: 'attention', label: 'Needs review', count: attentionCount },
                  { id: 'all', label: 'All rows', count: results.length },
                  { id: 'matched', label: 'Invoice found', count: counts.matched || 0 },
                ]}
              />
              <Input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search customer, file, invoice…" />
            </div>
            <div className="ir-table-wrap">
              <table className="ir-table">
                <thead>
                  <tr>
                    <th>Status</th><th>Customer</th><th>ChargeOver customer</th><th>Invoice month</th>
                    <th>CSV amount</th><th>Invoice</th><th>File / row</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((row, index) => (
                    <tr key={`${row.fileName}-${row.rowNumber}-${index}`}>
                      <td><span className={`ir-status ir-status--${row.status}`}>{STATUS_LABELS[row.status] || row.status}</span>{row.uploadDuplicate && <span className="ir-status ir-status--potential-duplicate">Repeated CSV row</span>}{row.outlier && <span className="ir-status ir-status--potential-duplicate">Amount outlier</span>}<small>{row.message}</small></td>
                      <td>{row.customerName || '—'}<small>ChargeOver ID: {row.customerNumber || '—'}</small></td>
                      <td>{row.chargeOverCompany || '—'}<small>{row.tenant || row.customerLookup || ''}</small></td>
                      <td>{row.invoiceDate || '—'}</td>
                      <td>{row.amount == null ? '—' : Number(row.amount).toLocaleString(undefined, { style: 'currency', currency: 'USD' })}</td>
                      <td>{row.invoiceId || '—'}<small>{row.invoiceAmount == null ? '' : `Amount: ${Number(row.invoiceAmount).toLocaleString(undefined, { style: 'currency', currency: 'USD' })}`}</small></td>
                      <td>{row.fileName}<small>Row {row.rowNumber}</small></td>
                    </tr>
                  ))}
                  {visibleRows.length === 0 && <tr><td className="ir-empty" colSpan="7">No rows match this filter.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="ir-footnote">Amount outliers use a broad statistical check within each CSV and are review prompts, not evidence of an error. Currency is displayed as USD.</div>
          </Card>
        </>
      )}
    </div>
  );
}

function SummaryTile({ label, value, tone = '' }) {
  return (
    <Card pad className={`ir-tile${tone ? ` ir-tile--${tone}` : ''}`}>
      <div>{label}</div>
      <strong>{value}</strong>
    </Card>
  );
}
