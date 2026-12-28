import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { FileUp, X, Loader2, Check, AlertCircle, ChevronRight, Upload, MapPin, Building2, Phone, Mail } from 'lucide-react';
import Papa from 'papaparse';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { toast } from 'sonner';
import { cn } from '../lib/utils';
import { enqueueGeocodeBackfill } from '../lib/geocodeBackfill';
import { offlineCache } from '../lib/offlineCache';
import { headerMatchesField, cellText, findCsvValue } from '../lib/clientImportParsing';

interface ParsedClient {
  name: string;
  nomeFantasia?: string;
  cnpj: string;
  address: string;
  city: string;
  state: string;
  phone: string;
  email: string;
}

const fmtCnpj = (c: string) => c.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5");

interface ImportStep {
  step: 1 | 2 | 3 | 4;
  label: string;
}

const STEPS: ImportStep[] = [
  { step: 1, label: 'Upload' },
  { step: 2, label: 'Prévia' },
  { step: 3, label: 'Endereços' },
  { step: 4, label: 'Concluído' },
];

interface ClientImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImportComplete?: () => void;
}

export default function ClientImportModal({ isOpen, onClose, onImportComplete }: ClientImportModalProps) {
  const { user } = useAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Guarda síncrona: setIsProcessing(true) só vale a partir do próximo render,
  // então um duplo-clique/duplo-toque rápido no botão chamava handleStartImport
  // duas vezes antes do React re-renderizar — importando (e inserindo) cada
  // cliente 2x. O ref é lido/escrito na hora, sem esperar re-render.
  const runningRef = useRef(false);
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3 | 4>(1);
  const [isDragging, setIsDragging] = useState(false);
  const [parsedClients, setParsedClients] = useState<ParsedClient[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processedCount, setProcessedCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [parseProgress, setParseProgress] = useState<{ cur: number; total: number; label: string } | null>(null);
  const [importResults, setImportResults] = useState<{ success: number; failed: number; locating: number; errors: string[] }>({
    success: 0,
    failed: 0,
    locating: 0,
    errors: [],
  });

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const parseCSV = (file: File): Promise<ParsedClient[]> => {
    return new Promise((resolve) => {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        complete: (results: any) => {
          const clients = results.data.map((row: any) => ({
            name: findCsvValue(row, 'name'),
            nomeFantasia: findCsvValue(row, 'fantasia'),
            cnpj: findCsvValue(row, 'cnpj'),
            address: findCsvValue(row, 'address'),
            city: findCsvValue(row, 'city'),
            state: findCsvValue(row, 'state'),
            phone: findCsvValue(row, 'phone'),
            email: findCsvValue(row, 'email'),
          }));
          resolve(clients.filter((c: ParsedClient) => c.cnpj));
        },
      });
    });
  };

  const parseExcel = async (file: File): Promise<ParsedClient[]> => {
    const buffer = await file.arrayBuffer();
    const { default: ExcelJS } = await import('exceljs'); // ~940 kB: só carrega quando o usuário importa/exporta planilha
        const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const worksheet = workbook.worksheets[0];

    if (!worksheet) return [];

    const clients: ParsedClient[] = [];
    const headers: Record<string, number> = {};

    worksheet.getRow(1).eachCell((cell, colNumber) => {
      const header = (cell.value || '').toString().toLowerCase();
      // "cliente"/"nome"/"razão social" são tão comuns em planilha de
      // representante comercial quanto "name"/"empresa" — só esses dois
      // faziam a coluna de nome nunca ser encontrada em arquivos reais
      // (era isso que quebrava com "A Cell needs a Row" no ExcelJS).
      // "fantasia" checado antes de "name": "Nome Fantasia" contém "nome"
      // e não pode roubar a coluna do nome principal.
      (['fantasia', 'name', 'cnpj', 'address', 'city', 'state', 'phone', 'email'] as const).forEach((field) => {
        if (field === 'name' && headers.fantasia === colNumber) return;
        if (headerMatchesField(header, field)) headers[field] = colNumber;
      });
    });

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;

      const client: ParsedClient = {
        name: cellText(row, headers.name),
        nomeFantasia: cellText(row, headers.fantasia),
        cnpj: cellText(row, headers.cnpj),
        address: cellText(row, headers.address),
        city: cellText(row, headers.city),
        state: cellText(row, headers.state),
        phone: cellText(row, headers.phone),
        email: cellText(row, headers.email),
      };

      if (client.cnpj) {
        clients.push(client);
      }
    });

    return clients;
  };

  const handleFileUpload = async (file: File) => {
    if (!file) return;

    setIsProcessing(true);
    setParseProgress({ cur: 0, total: 0, label: 'Lendo o arquivo…' });
    try {
      let clients: ParsedClient[] = [];
      const fileName = file.name.toLowerCase();
      const isSheet = fileName.endsWith('.csv') || fileName.endsWith('.xlsx') || fileName.endsWith('.xls') || file.type.includes('spreadsheet');

      const { parseFileForCnpjs, parseFileForClients } = await import('../lib/clientImport');
      const { lookupCnpj } = await import('../lib/cnpjLookup');

      // Busca CNPJ na Receita em blocos de 4, alimentando a barra de progresso.
      const enrichCnpjs = async (rows: { cnpj?: string; name?: string; city?: string; state?: string }[]): Promise<ParsedClient[]> => {
        const out: ParsedClient[] = [];
        setParseProgress({ cur: 0, total: rows.length, label: 'Buscando dados na Receita…' });
        for (let i = 0; i < rows.length; i += 4) {
          const parte = await Promise.all(
            rows.slice(i, i + 4).map(async (r) => {
              const f = r.cnpj && r.cnpj.length === 14 ? await lookupCnpj(r.cnpj).catch(() => null) : null;
              const cnpj = r.cnpj && r.cnpj.length === 14 ? r.cnpj : '';
              return {
                name: f?.name || r.name?.trim() || f?.nomeFantasia || (cnpj ? `CNPJ ${fmtCnpj(cnpj)}` : 'Cliente'),
                nomeFantasia: f?.nomeFantasia || '',
                cnpj,
                address: f?.address || '',
                city: f?.city || r.city || '',
                state: f?.state || r.state || '',
                phone: '',
                email: '',
              } as ParsedClient;
            })
          );
          out.push(...parte);
          setParseProgress({ cur: Math.min(i + 4, rows.length), total: rows.length, label: 'Buscando dados na Receita…' });
        }
        return out;
      };

      // 1) Planilha com coluna de nome → usa direto (mas enriquece com a Receita se tiver CNPJ).
      if (isSheet) {
        clients = fileName.endsWith('.csv') ? await parseCSV(file) : await parseExcel(file);
      }
      const temNome = clients.filter((c) => c.name?.trim());

      if (temNome.length > 0) {
        clients = temNome;
      } else {
        // 2) Qualquer arquivo → tenta achar CNPJs e buscar na Receita.
        setParseProgress({ cur: 0, total: 0, label: 'Procurando CNPJs no arquivo…' });
        const cnpjs = Array.from(new Set(await parseFileForCnpjs(file)));

        if (cnpjs.length > 0) {
          clients = await enrichCnpjs(cnpjs.map((cnpj) => ({ cnpj })));
        } else {
          // 3) Sem CNPJ → pede pro AI extrair a lista de clientes pelos nomes.
          setParseProgress({ cur: 0, total: 0, label: 'Lendo a lista de clientes…' });
          const rows = await parseFileForClients(file);
          if (rows.length === 0) {
            toast.error('Não consegui identificar clientes nem CNPJs nesse arquivo. Tente uma planilha com uma coluna "Empresa" ou "CNPJ".');
            return;
          }
          clients = await enrichCnpjs(rows);
        }
      }

      if (clients.length === 0) {
        toast.error('Nenhum cliente válido encontrado no arquivo.');
        return;
      }

      setParsedClients(clients);
      setCurrentStep(2);
    } catch (error) {
      console.error('Erro ao processar arquivo:', error);
      toast.error('Erro ao processar arquivo.');
    } finally {
      setIsProcessing(false);
      setParseProgress(null);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);

    const files = e.dataTransfer.files;
    if (files.length > 0) {
      handleFileUpload(files[0]);
    }
  };

  const handleStartImport = async () => {
    // A busca de endereços e a gravação dependem de rede; sem essa guarda,
    // offline isso "terminava" sem erro nenhum importando 0 clientes.
    if (!offlineCache.isOnline()) {
      toast.error('Importação de clientes precisa de internet.');
      return;
    }
    if (runningRef.current) return;
    runningRef.current = true;

    setCurrentStep(3);
    setIsProcessing(true);
    setTotalCount(parsedClients.length);
    let completed = 0;

    const { lookupCnpj } = await import('../lib/cnpjLookup');

    // Só o endereço é buscado aqui. A posição no mapa vem depois, em segundo
    // plano (geocodeBackfill): o serviço de mapas aceita 1 consulta por
    // segundo, e esperar por ela travaria a importação de listas grandes.
    const CHUNK_SIZE = 5;
    const preparedClients: ParsedClient[] = [];

    for (let i = 0; i < parsedClients.length; i += CHUNK_SIZE) {
      const chunk = parsedClients.slice(i, i + CHUNK_SIZE);
      const results = await Promise.all(
        chunk.map(async (client) => {
          try {
            let { address, city, state } = client;

            // Planilha com nome + CNPJ mas sem endereço (ex.: lista de lojas
            // de uma rede) — busca o endereço oficial na Receita antes de
            // gravar. Mantém o nome do arquivo
            // (mais específico por filial do que a razão social da Receita).
            if (!address && client.cnpj) {
              const found = await lookupCnpj(client.cnpj).catch(() => null);
              if (found) {
                address = found.address;
                city = city || found.city;
                state = state || found.state;
              }
            }

            setProcessedCount(++completed);
            return { ...client, address, city, state };
          } catch (error) {
            setProcessedCount(++completed);
            return client;
          }
        })
      );
      preparedClients.push(...results);
    }

    setParsedClients(preparedClients);
    await handleImport(preparedClients);
  };

  const handleImport = async (clients: ParsedClient[]) => {
    if (!user?.id) {
      toast.error('Usuário não autenticado.');
      return;
    }

    setCurrentStep(4);
    setIsProcessing(true);
    setTotalCount(clients.length);
    setProcessedCount(0);
    let successCount = 0;
    let failCount = 0;
    const errors: string[] = [];
    const insertedIds: string[] = [];
    let done = 0;

    for (const client of clients) {
      try {
        const { data, error } = await supabase.from('clients').insert({
          user_id: user.id,
          name: client.name,
          nome_fantasia: client.nomeFantasia || null,
          cnpj: client.cnpj || null,
          address: client.address || null,
          city: client.city || null,
          // "clients_state_check" exige exatamente 2 caracteres — string vazia
          // (cliente sem UF resolvida, ex.: busca de CNPJ na Receita falhou por
          // rate limit) violava a constraint e derrubava o insert inteiro.
          state: client.state || null,
          phone: client.phone || null,
          email: client.email || null,
          status: 'Ativo',
        }).select('id').single();

        if (error) {
          failCount++;
          errors.push(`${client.name}: ${error.message}`);
        } else {
          successCount++;
          if (data?.id) insertedIds.push(data.id);
        }
      } catch (error: any) {
        failCount++;
        errors.push(`${client.name}: ${error.message}`);
      }
      setProcessedCount(++done);
    }

    enqueueGeocodeBackfill(user.id, insertedIds);
    setImportResults({ success: successCount, failed: failCount, locating: insertedIds.length, errors });
    setIsProcessing(false);

    if (successCount > 0) {
      toast.success(`${successCount} cliente(s) importado(s) com sucesso!`, {
        description: `${insertedIds.length} ainda sem localização. Estamos buscando no mapa enquanto você usa o app e avisamos quando terminar.`,
        duration: 10_000,
      });
      onImportComplete?.();
    }
    if (failCount > 0) {
      toast.error(`${failCount} cliente(s) falharam na importação.`);
    }
  };

  const handleReset = () => {
    runningRef.current = false;
    setCurrentStep(1);
    setParsedClients([]);
    setImportResults({ success: 0, failed: 0, locating: 0, errors: [] });
    setProcessedCount(0);
    setTotalCount(0);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        className="bg-white dark:bg-zinc-900 rounded-[32px] border border-slate-200 dark:border-zinc-800 max-w-2xl w-full max-h-[90vh] overflow-y-auto"
      >
        {/* Header */}
        <div className="sticky top-0 bg-white dark:bg-zinc-900 border-b border-slate-200 dark:border-zinc-800 p-6 flex items-center justify-between">
          <div>
            <h2 className="text-2xl font-black text-slate-900 dark:text-zinc-100 uppercase tracking-tighter">Importar Clientes</h2>
            <p className="text-xs font-medium text-slate-400 mt-1">Importar clientes em lote via CSV ou Excel</p>
          </div>
          <button
            onClick={handleReset}
            className="p-2 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-xl transition-colors"
          >
            <X className="w-5 h-5 text-slate-400" />
          </button>
        </div>

        {/* Progress Steps */}
        <div className="px-6 py-4 bg-slate-50 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            {STEPS.map((s, i) => (
              <React.Fragment key={s.step}>
                <div
                  className={cn(
                    'flex items-center justify-center w-10 h-10 rounded-full font-black text-xs uppercase transition-all',
                    currentStep >= s.step
                      ? 'bg-emerald-500 text-white'
                      : 'bg-slate-200 dark:bg-zinc-800 text-slate-400'
                  )}
                >
                  {currentStep > s.step ? <Check className="w-5 h-5" /> : s.step}
                </div>
                {i < STEPS.length - 1 && (
                  <div
                    className={cn(
                      'flex-1 h-1 transition-all',
                      currentStep > s.step ? 'bg-emerald-500' : 'bg-slate-200 dark:bg-zinc-800'
                    )}
                  />
                )}
              </React.Fragment>
            ))}
          </div>
          <div className="mt-3 text-xs font-medium text-slate-600 dark:text-slate-400">
            {STEPS.find(s => s.step === currentStep)?.label}
          </div>
        </div>

        {/* Content */}
        <div className="p-6">
          <AnimatePresence mode="wait">
            {/* Step 1: Upload */}
            {currentStep === 1 && (
              <motion.div
                key="step1"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="space-y-4"
              >
                {isProcessing && parseProgress ? (
                  <div className="border-2 border-dashed border-emerald-300 dark:border-emerald-800 rounded-2xl p-8 space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                        <Loader2 className="w-4 h-4 animate-spin text-emerald-600" /> {parseProgress.label}
                      </p>
                      {parseProgress.total > 0 && (
                        <p className="text-sm font-black text-emerald-600 tabular-nums">
                          {parseProgress.cur}/{parseProgress.total}
                        </p>
                      )}
                    </div>
                    <div className="w-full bg-slate-200 dark:bg-zinc-800 rounded-full h-2 overflow-hidden">
                      <div
                        className={cn(
                          'bg-emerald-500 h-2 rounded-full transition-all',
                          parseProgress.total === 0 && 'animate-pulse w-1/3'
                        )}
                        style={parseProgress.total > 0 ? { width: `${(parseProgress.cur / parseProgress.total) * 100}%` } : undefined}
                      />
                    </div>
                  </div>
                ) : (
                <div
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                  className={cn(
                    'border-2 border-dashed rounded-2xl p-8 text-center cursor-pointer transition-all',
                    isDragging
                      ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/20'
                      : 'border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
                  )}
                >
                  <Upload className="w-12 h-12 mx-auto mb-3 text-slate-400" />
                  <p className="font-black text-slate-900 dark:text-zinc-100 text-lg mb-1">Arraste seu arquivo aqui</p>
                  <p className="text-sm text-slate-500 mb-3">ou clique para selecionar</p>
                  <p className="text-xs text-slate-400">CSV, Excel, PDF, foto ou lista de CNPJs (.csv, .xlsx, .xls, .pdf, .txt, .jpg, .png)</p>
                </div>
                )}

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.xlsx,.xls,.pdf,.txt,image/*"
                  onChange={(e) => e.target.files?.[0] && handleFileUpload(e.target.files[0])}
                  className="hidden"
                />

                <div className="bg-blue-50 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-900 rounded-xl p-4">
                  <p className="text-xs text-blue-800 dark:text-blue-200 font-medium">
                    <strong>Planilha:</strong> colunas Empresa/Razão Social, CNPJ, Endereço, Cidade, Estado, Telefone, Email, Nome Fantasia (as extras são opcionais).<br />
                    <strong>PDF / foto / lista de CNPJs:</strong> o sistema lê os CNPJs do arquivo e busca a razão social e o nome fantasia na Receita automaticamente.
                  </p>
                </div>
              </motion.div>
            )}

            {/* Step 2: Preview */}
            {currentStep === 2 && (
              <motion.div
                key="step2"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="space-y-4"
              >
                <div className="flex items-center justify-between">
                  <p className="font-bold text-slate-900 dark:text-zinc-100">{parsedClients.length} cliente(s) encontrado(s)</p>
                  <button
                    onClick={() => setCurrentStep(1)}
                    className="text-sm text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 transition-colors"
                  >
                    Escolher outro arquivo
                  </button>
                </div>

                <div className="space-y-3 max-h-64 overflow-y-auto">
                  {parsedClients.slice(0, 10).map((client, idx) => (
                    <div key={idx} className="p-3 bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 rounded-xl">
                      <p className="font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                        <Building2 className="w-4 h-4 text-slate-400" />
                        {client.name}
                      </p>
                      <p className="text-xs text-slate-500 mt-1">CNPJ: {client.cnpj}</p>
                      {client.address && (
                        <p className="text-xs text-slate-500 flex items-center gap-1 mt-1">
                          <MapPin className="w-3 h-3" /> {client.city}, {client.state}
                        </p>
                      )}
                      {client.phone && (
                        <p className="text-xs text-slate-500 flex items-center gap-1 mt-1">
                          <Phone className="w-3 h-3" /> {client.phone}
                        </p>
                      )}
                      {client.email && (
                        <p className="text-xs text-slate-500 flex items-center gap-1 mt-1">
                          <Mail className="w-3 h-3" /> {client.email}
                        </p>
                      )}
                    </div>
                  ))}
                </div>

                {parsedClients.length > 10 && (
                  <p className="text-xs text-slate-500 text-center">
                    E mais {parsedClients.length - 10} cliente(s)...
                  </p>
                )}

                <button
                  onClick={handleStartImport}
                  disabled={isProcessing}
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-black py-4 rounded-2xl text-xs uppercase tracking-widest transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {isProcessing ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" /> Processando
                    </>
                  ) : (
                    <>
                      Continuar <ChevronRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </motion.div>
            )}

            {/* Step 3: Geocoding */}
            {currentStep === 3 && (
              <motion.div
                key="step3"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="space-y-4"
              >
                <div className="flex items-center justify-between mb-4">
                  <p className="font-bold text-slate-900 dark:text-zinc-100">Buscando endereços...</p>
                  <p className="text-sm font-bold text-emerald-600">
                    {processedCount}/{totalCount}
                  </p>
                </div>

                <div className="w-full bg-slate-200 dark:bg-zinc-800 rounded-full h-2">
                  <motion.div
                    initial={{ width: 0 }}
                    animate={{ width: `${(processedCount / totalCount) * 100}%` }}
                    className="bg-emerald-500 h-2 rounded-full transition-all"
                  />
                </div>

                <div className="bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 rounded-xl p-4">
                  <p className="text-xs text-slate-600 dark:text-slate-400 text-center">
                    A localização no mapa é preenchida depois, sem você precisar esperar.
                  </p>
                </div>
              </motion.div>
            )}

            {/* Step 4: Complete (ou salvando) */}
            {currentStep === 4 && isProcessing && (
              <motion.div key="step4-saving" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-4">
                <div className="flex items-center justify-between">
                  <p className="font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-emerald-600" /> Salvando clientes…
                  </p>
                  <p className="text-sm font-black text-emerald-600 tabular-nums">{processedCount}/{totalCount}</p>
                </div>
                <div className="w-full bg-slate-200 dark:bg-zinc-800 rounded-full h-2 overflow-hidden">
                  <div className="bg-emerald-500 h-2 rounded-full transition-all" style={{ width: `${totalCount ? (processedCount / totalCount) * 100 : 0}%` }} />
                </div>
              </motion.div>
            )}
            {currentStep === 4 && !isProcessing && (
              <motion.div
                key="step4"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="space-y-4 text-center"
              >
                <div className={cn(
                  'w-16 h-16 rounded-full mx-auto flex items-center justify-center',
                  importResults.success > 0 && importResults.failed === 0
                    ? 'bg-emerald-100 dark:bg-emerald-950'
                    : 'bg-yellow-100 dark:bg-yellow-950'
                )}>
                  {importResults.success > 0 && importResults.failed === 0 ? (
                    <Check className="w-8 h-8 text-emerald-600" />
                  ) : (
                    <AlertCircle className="w-8 h-8 text-yellow-600" />
                  )}
                </div>

                <div>
                  <p className="font-black text-slate-900 dark:text-zinc-100 text-lg mb-1">Importação Concluída!</p>
                  <p className="text-sm text-slate-600 dark:text-slate-400">
                    {importResults.success} cliente(s) importado(s) com sucesso
                  </p>
                  {importResults.locating > 0 && (
                    <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
                      {importResults.locating} ainda sem localização: estamos buscando no mapa
                    </p>
                  )}
                  {importResults.failed > 0 && (
                    <p className="text-sm text-yellow-600 dark:text-yellow-400 mt-1">
                      {importResults.failed} falha(s) - verifique os dados
                    </p>
                  )}
                </div>

                {importResults.errors.length > 0 && importResults.failed <= 3 && (
                  <div className="bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900 rounded-xl p-3">
                    <p className="text-xs font-bold text-red-800 dark:text-red-200 mb-2">Erros encontrados:</p>
                    {importResults.errors.slice(0, 3).map((error, idx) => (
                      <p key={idx} className="text-xs text-red-700 dark:text-red-300 text-left">{error}</p>
                    ))}
                  </div>
                )}

                <button
                  onClick={handleReset}
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-black py-4 rounded-2xl text-xs uppercase tracking-widest transition-all"
                >
                  Concluído
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </motion.div>
    </div>
  );
}
