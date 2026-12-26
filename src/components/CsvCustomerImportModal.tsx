import React, { useState, useRef } from 'react';
import { AppLoader } from './AppLoader';
import {
  X,
  Upload,
  FileSpreadsheet,
  Download,
  CheckCircle2,
  AlertCircle,
  RefreshCw
} from 'lucide-react';
import { CustomerService } from '../services/api';

interface CsvCustomerImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImportSuccess: () => void;
}

interface ParsedCustomerRow {
  code: string;
  name: string;
  companyName?: string;
  phone: string;
  deliveryAddress: string;
  city: string;
  route?: string;
  creditLimit: number;
}

export const CsvCustomerImportModal: React.FC<CsvCustomerImportModalProps> = ({
  isOpen,
  onClose,
  onImportSuccess
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState('');
  const [parsedRows, setParsedRows] = useState<ParsedCustomerRow[]>([]);
  const [duplicateMode, setDuplicateMode] = useState<'SKIP' | 'UPDATE'>('SKIP');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null);

  if (!isOpen) return null;

  const parseCsvLine = (line: string): string[] => {
    const res: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        res.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    res.push(current.trim());
    return res;
  };

  const normalizeHeader = (h: string): string => {
    const clean = h.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (['code', 'customercode', 'clientcode', 'id'].includes(clean)) return 'code';
    if (['name', 'customername', 'shopname', 'outletname'].includes(clean)) return 'name';
    if (['companyname', 'contactperson', 'owner', 'contact'].includes(clean)) return 'companyName';
    if (['phone', 'mobileno', 'mobile', 'telno', 'tel', 'telephone'].includes(clean)) return 'phone';
    if (['address', 'deliveryaddress', 'street', 'shopno'].includes(clean)) return 'deliveryAddress';
    if (['city', 'citydistrict', 'town', 'district'].includes(clean)) return 'city';
    if (['route', 'routename', 'beatdescription', 'routecode', 'beat'].includes(clean)) return 'route';
    if (['creditlimit', 'limit'].includes(clean)) return 'creditLimit';
    return clean;
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    setResult(null);

    const reader = new FileReader();
    reader.onload = (ev) => {
      const content = ev.target?.result as string;
      if (!content) return;
      const lines = content.split(/\r?\n/).filter(l => l.trim().length > 0);
      if (lines.length < 2) {
        setResult({ success: false, message: 'CSV file is empty or only contains a header.' });
        return;
      }

      const rawHeaders = parseCsvLine(lines[0]);
      const headerMap: Record<number, string> = {};
      rawHeaders.forEach((h, idx) => {
        headerMap[idx] = normalizeHeader(h);
      });

      const rows: ParsedCustomerRow[] = [];
      let autoSeq = 1;
      for (let i = 1; i < lines.length; i++) {
        const vals = parseCsvLine(lines[i]);
        const obj: any = {};
        vals.forEach((v, idx) => {
          const k = headerMap[idx];
          if (k) obj[k] = v;
        });

        const name = String(obj.name || '').trim();
        if (!name) continue;

        const code = String(obj.code || '').trim().toUpperCase() || `CUST-${String(autoSeq++).padStart(4, '0')}`;
        const city = String(obj.city || 'Akurana').trim() || 'Akurana';
        rows.push({
          code,
          name,
          companyName: obj.companyName ? String(obj.companyName).trim() : undefined,
          phone: String(obj.phone || '-').trim() || '-',
          deliveryAddress: String(obj.deliveryAddress || city).trim() || city,
          city,
          route: obj.route ? String(obj.route).trim() : undefined,
          creditLimit: parseFloat(obj.creditLimit || '50000') || 50000
        });
      }

      if (rows.length === 0) {
        setResult({ success: false, message: 'No valid customer rows found. Ensure your CSV has a "Name" column.' });
      }
      setParsedRows(rows);
    };
    reader.readAsText(file);
  };

  const handleDownloadTemplate = () => {
    const csv = [
      'Code,Name,CompanyName,Phone,Address,City,Route,CreditLimit',
      '"CUST-001","Abc Stores","Nimal Perera","0771234567","431 Madawala Rd","Katugastota","Katugastota Route",50000'
    ].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.setAttribute('download', 'suriya_sri_customers_template.csv');
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleExecuteImport = async () => {
    if (parsedRows.length === 0) return;
    try {
      setIsSubmitting(true);
      setResult(null);

      // Send in chunks of 1,000 so even 8,000+ customers import smoothly without timeouts
      const CHUNK = 1000;
      let totalCreated = 0;
      let totalUpdated = 0;
      let totalSkipped = 0;

      for (let i = 0; i < parsedRows.length; i += CHUNK) {
        const chunk = parsedRows.slice(i, i + CHUNK);
        setProgressText(`Importing ${Math.min(i + CHUNK, parsedRows.length)} of ${parsedRows.length}...`);
        const res = await CustomerService.bulkImport(chunk, duplicateMode);
        totalCreated += res.createdCount;
        totalUpdated += res.updatedCount;
        totalSkipped += res.skippedCount;
      }

      setResult({
        success: true,
        message: `Done! Created ${totalCreated} customers${totalUpdated > 0 ? `, updated ${totalUpdated}` : ''}${totalSkipped > 0 ? `, skipped ${totalSkipped} duplicates` : ''}.`
      });
      onImportSuccess();
    } catch (err: any) {
      setResult({
        success: false,
        message: err.response?.data?.error || err.message || 'Failed to import customers.'
      });
    } finally {
      setIsSubmitting(false);
      setProgressText('');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[88vh]">
        <div className="p-5 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <FileSpreadsheet className="w-4 h-4 text-blue-600" />
              <span>Bulk Import Customers (CSV)</span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Upload your customer sheet to register thousands of retail accounts in seconds.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-500 hover:text-slate-700 p-1 rounded-xl cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv"
                onChange={handleFileUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="px-4 py-2 bg-slate-900 hover:bg-black text-white rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{fileName ? 'Change CSV File' : 'Choose CSV File'}</span>
              </button>
              {fileName && <span className="text-xs font-mono text-slate-600">{fileName}</span>}
            </div>

            <button
              type="button"
              onClick={handleDownloadTemplate}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Template</span>
            </button>
          </div>

          <div className="flex items-center justify-between bg-slate-50 p-3 rounded-xl border border-slate-200/80 text-xs">
            <span className="font-semibold text-slate-700">If Customer Code already exists:</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setDuplicateMode('SKIP')}
                className={`px-3 py-1 rounded-lg font-bold cursor-pointer ${
                  duplicateMode === 'SKIP' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 border border-slate-200'
                }`}
              >
                Skip
              </button>
              <button
                type="button"
                onClick={() => setDuplicateMode('UPDATE')}
                className={`px-3 py-1 rounded-lg font-bold cursor-pointer ${
                  duplicateMode === 'UPDATE' ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 border border-slate-200'
                }`}
              >
                Overwrite
              </button>
            </div>
          </div>

          {result && (
            <div
              className={`p-3.5 rounded-xl border text-xs font-semibold flex items-center gap-2 ${
                result.success
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              {result.success ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
              <span>{result.message}</span>
            </div>
          )}

          {parsedRows.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-700">
                Ready to import <strong className="text-blue-600 font-mono">{parsedRows.length}</strong> customers (showing first 30):
              </div>
              <div className="border border-slate-200 rounded-2xl overflow-x-auto max-h-60">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-xs font-bold uppercase text-slate-500 border-b border-slate-100 sticky top-0">
                    <tr>
                      <th className="py-2 px-3">Code</th>
                      <th className="py-2 px-3">Name</th>
                      <th className="py-2 px-3">Phone</th>
                      <th className="py-2 px-3">City / Address</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {parsedRows.slice(0, 30).map((r, i) => (
                      <tr key={i}>
                        <td className="py-2 px-3 font-mono font-bold text-slate-800">{r.code}</td>
                        <td className="py-2 px-3 font-medium text-slate-900">{r.name}</td>
                        <td className="py-2 px-3 font-mono text-slate-500">{r.phone}</td>
                        <td className="py-2 px-3 text-slate-500 truncate max-w-[180px]">{r.deliveryAddress}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div className="p-4 border-t border-slate-100 bg-slate-50/60 flex items-center justify-between">
          <span className="text-xs font-medium text-slate-500">{progressText}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
            >
              Close
            </button>
            <button
              type="button"
              disabled={isSubmitting || parsedRows.length === 0}
              title={parsedRows.length === 0 ? 'Upload a valid CSV file with customer rows first' : (isSubmitting ? 'Importing customers...' : undefined)}
              onClick={handleExecuteImport}
              className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isSubmitting && <AppLoader className="w-3.5 h-3.5" />}
              <span>{isSubmitting ? 'Importing...' : `Import ${parsedRows.length || ''} Customers`}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

