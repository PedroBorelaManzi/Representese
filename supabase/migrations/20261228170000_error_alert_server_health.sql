-- Dados do servidor para o e-mail de alerta (Edge Function error-alert).
-- Só leitura: não cria tabela, não altera dados nem agendamentos. A função
-- error-alert funciona sem esta migration; com ela, passa a avisar também de:
--   * tarefas agendadas que falharam (cron.job_run_details)
--   * chamadas internas com erro ou sem resposta (net._http_response, que o
--     pg_net guarda por poucas horas e não diz qual URL foi chamada)
--   * conexões do banco perto do limite, e tamanho do banco
-- Uso de memória (RAM) não é visível por SQL e por isso não entra.
-- Cada bloco falha sozinho: se um esquema não existir, volta null só nele.
create or replace function public.error_alert_server_health(p_since timestamptz, p_until timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cron jsonb;
  v_http jsonb;
  v_size numeric;
  v_conn bigint;
  v_max int;
begin
  begin
    select coalesce(jsonb_agg(to_jsonb(f)), '[]'::jsonb) into v_cron
    from (
      select coalesce(j.jobname, 'tarefa ' || d.jobid) as job,
             count(*) as count,
             max(d.end_time) as last_at,
             left((array_agg(d.return_message order by d.end_time desc))[1], 300) as message
      from cron.job_run_details d
      left join cron.job j on j.jobid = d.jobid
      where d.status = 'failed' and d.end_time >= p_since and d.end_time < p_until
      group by 1
      order by 2 desc
      limit 20
    ) f;
  exception when others then v_cron := null;
  end;

  begin
    -- Sem "content" nem "headers": podem trazer dados de clientes.
    select coalesce(jsonb_agg(to_jsonb(f)), '[]'::jsonb) into v_http
    from (
      select r.created as at, r.status_code as status, r.timed_out, left(r.error_msg, 200) as error
      from net._http_response r
      where r.created >= p_since and r.created < p_until
        and (r.status_code >= 400 or r.timed_out or r.error_msg is not null)
      order by r.created desc
      limit 200
    ) f;
  exception when others then v_http := null;
  end;

  begin
    v_size := round(pg_catalog.pg_database_size(pg_catalog.current_database()) / 1048576.0, 1);
  exception when others then v_size := null;
  end;

  begin
    -- Conta também alguns processos internos: pode passar um pouco do real.
    select sum(numbackends) into v_conn from pg_catalog.pg_stat_database;
    v_max := pg_catalog.current_setting('max_connections')::int;
  exception when others then v_conn := null; v_max := null;
  end;

  return jsonb_build_object(
    'cron_failures', v_cron,
    'http_failures', v_http,
    'db_size_mb', v_size,
    'connections', v_conn,
    'max_connections', v_max
  );
end;
$$;

revoke all on function public.error_alert_server_health(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.error_alert_server_health(timestamptz, timestamptz) to service_role;
