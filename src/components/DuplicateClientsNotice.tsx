import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import { toast } from 'sonner';
import { Button, Modal, useConfirm } from './ui';
import { cn } from '../lib/utils';
import { syncQueue } from '../lib/syncQueue';
import { canSelect, type DuplicateGroup } from '../lib/duplicateClients';
import { deleteDuplicateClients, loadDuplicateGroups } from '../services/duplicateClientsService';

const OPEN_DELAY_MS = 3_000;
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const NEVER = 'never';
const snoozeKey = (userId: string) => `rm_duplicate_clients_snooze_${userId}`;

function isSnoozed(userId: string): boolean {
  try {
    const value = localStorage.getItem(snoozeKey(userId));
    return value === NEVER || Number(value) > Date.now();
  } catch { return false; }
}

function snooze(userId: string, value: string) {
  try { localStorage.setItem(snoozeKey(userId), value); } catch { /* volta a perguntar na próxima vez */ }
}

/** Ao abrir o app, mostra os clientes com o mesmo CNPJ. A pessoa marca o que quer
 *  excluir e confirma; nada vem marcado e nada sai sem a confirmação. */
export default function DuplicateClientsNotice({ userId, isOnline }: { userId: string; isOnline: boolean }) {
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const confirming = useRef(false); // Esc na confirmação não pode fechar também o aviso
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!isOnline || isSnoozed(userId)) return;
    let active = true;
    const timer = setTimeout(async () => {
      // Com mudança feita sem internet ainda por enviar, o servidor está desatualizado.
      if (syncQueue.getPendingCount() > 0) return;
      try {
        const found = await loadDuplicateGroups(userId);
        if (!active || !found.length) return;
        setGroups(found);
        setSelected(new Set());
        setOpen(true);
      } catch (err) {
        console.warn('Clientes repetidos: não foi possível verificar agora.', err);
      }
    }, OPEN_DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [userId, isOnline]);

  const later = () => {
    if (deleting || confirming.current) return;
    snooze(userId, String(Date.now() + SNOOZE_MS));
    setOpen(false);
  };

  const never = () => {
    snooze(userId, NEVER);
    setOpen(false);
  };

  const toggle = (group: DuplicateGroup, id: string) => {
    if (!canSelect(group, id, selected)) return;
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    setSelected(next);
  };

  const handleDelete = async () => {
    const names = groups.flatMap((g) => g.clients).filter((c) => selected.has(c.id)).map((c) => c.name);
    confirming.current = true;
    const accepted = await confirm({
      title: names.length === 1 ? 'Excluir 1 cadastro' : `Excluir ${names.length} cadastros`,
      message: `${names.join(', ')}. O outro cadastro de cada empresa continua com você.`,
      confirmLabel: 'Excluir',
    });
    setTimeout(() => { confirming.current = false; }, 0);
    if (!accepted) return;

    setDeleting(true);
    try {
      const removed = await deleteDuplicateClients(userId, [...selected]);
      await queryClient.invalidateQueries({ queryKey: ['clients'] });
      if (removed.length === selected.size) {
        toast.success(removed.length === 1 ? 'Cadastro repetido excluído.' : `${removed.length} cadastros repetidos excluídos.`);
      } else {
        toast.warning(`${removed.length} de ${selected.size} excluídos. Os outros mudaram e ficaram na sua lista.`);
      }
      setOpen(false);
    } catch (err) {
      console.error('Clientes repetidos: falha ao excluir.', err);
      toast.error('Não foi possível excluir agora. Tente de novo.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal isOpen={open} onClose={later} title="Clientes repetidos">
      <p className="text-sm text-zinc-600 dark:text-zinc-300">
        {groups.length === 1 ? 'Esta empresa está cadastrada' : `Estas ${groups.length} empresas estão cadastradas`} mais
        de uma vez, com o mesmo CNPJ. Marque os cadastros que você quer excluir.
      </p>

      <div className="mt-5 space-y-4">
        {groups.map((group) => (
          <fieldset key={group.cnpj} className="rounded-2xl border border-zinc-200 dark:border-zinc-700 overflow-hidden">
            <legend className="sr-only">CNPJ {group.cnpj}</legend>
            {group.clients.map((client) => {
              const enabled = canSelect(group, client.id, selected) && !deleting;
              return (
                <label
                  key={client.id}
                  className={cn(
                    'flex items-start gap-3 px-4 py-3 border-b last:border-b-0 border-zinc-100 dark:border-zinc-800',
                    enabled ? 'cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/60' : 'cursor-not-allowed',
                  )}
                >
                  {client.locked ? (
                    <Lock className="w-5 h-5 mt-0.5 shrink-0 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
                  ) : (
                    <input
                      type="checkbox"
                      checked={selected.has(client.id)}
                      disabled={!enabled}
                      onChange={() => toggle(group, client.id)}
                      className="w-5 h-5 mt-0.5 shrink-0 accent-red-600"
                    />
                  )}
                  <span className="min-w-0">
                    <span className="block text-sm font-bold text-zinc-900 dark:text-white break-words">{client.name}</span>
                    {client.nome_fantasia && client.nome_fantasia !== client.name && (
                      <span className="block text-xs text-zinc-600 dark:text-zinc-300 break-words">{client.nome_fantasia}</span>
                    )}
                    <span className="block text-xs text-zinc-600 dark:text-zinc-400 break-words">
                      {[client.address?.replace(/^[\s,]+/, ''), client.city?.replace(/^[\s|]+/, '')].filter(Boolean).join(' · ') || 'Sem endereço'}
                    </span>
                    <span className="block mt-1 text-xs font-bold text-zinc-700 dark:text-zinc-300">
                      {client.orders > 0
                        ? `${client.orders} ${client.orders === 1 ? 'pedido' : 'pedidos'}. Este fica.`
                        : client.locked ? 'Tem histórico. Este fica.' : 'Sem pedidos'}
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>
        ))}
      </div>

      <div className="mt-6 flex flex-col sm:flex-row-reverse gap-3">
        <Button variant="danger" size="lg" className="flex-1" disabled={!selected.size} loading={deleting} onClick={handleDelete}>
          {selected.size ? `Excluir marcados (${selected.size})` : 'Excluir marcados'}
        </Button>
        <Button variant="secondary" size="lg" className="flex-1" disabled={deleting} onClick={later}>Agora não</Button>
      </div>
      <button
        type="button"
        onClick={never}
        disabled={deleting}
        className="mt-4 w-full text-xs font-bold text-zinc-600 dark:text-zinc-400 underline underline-offset-4"
      >
        Manter todos e não perguntar mais
      </button>
    </Modal>
  );
}
