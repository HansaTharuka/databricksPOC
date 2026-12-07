import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import TableChartOutlinedIcon from '@mui/icons-material/TableChartOutlined';
import TerminalIcon from '@mui/icons-material/Terminal';
import { Box, ButtonBase, Collapse, Link, Paper, Stack, Typography, keyframes } from '@mui/material';
import { useEffect, useState } from 'react';

/** Mirrors GenieStatusData in apps/api/src/mastra/tools/ask-genie.tool.ts. */
export interface GenieStatusStep {
  label: string;
  detail?: string;
  kind: 'info' | 'sql' | 'result';
  state: 'done' | 'active';
}

export interface GenieResultTable {
  itemId: string;
  sql: string;
  columns: Array<{ name: string; type?: string }>;
  rows: Array<Array<string | null>>;
  totalRowCount?: number;
  truncated: boolean;
  error?: string;
}

export interface GenieStatusData {
  title: string;
  status: 'in_progress' | 'completed' | 'incomplete' | 'failed' | 'pending_approval' | 'cancelled';
  steps: GenieStatusStep[];
  queries: Array<{ itemId: string; sql: string }>;
  results: GenieResultTable[];
  deepLink?: string;
  elapsedMs: number;
  /** Genie's own view will replace this panel when the answer is ready; show progress only. */
  viewPending?: boolean;
}

const pulse = keyframes`
  0% { transform: scale(0.85); opacity: 1; }
  50% { transform: scale(1.25); opacity: 0.5; }
  100% { transform: scale(0.85); opacity: 1; }
`;

function StepIcon({ kind }: { kind: GenieStatusStep['kind'] }) {
  const sx = { fontSize: 18, color: 'text.secondary' };
  if (kind === 'sql') return <TerminalIcon sx={sx} />;
  if (kind === 'result') return <TableChartOutlinedIcon sx={sx} />;
  return <InfoOutlinedIcon sx={sx} />;
}

function StepCard({ step }: { step: GenieStatusStep }) {
  const [open, setOpen] = useState(false);
  const active = step.state === 'active';
  const expandable = Boolean(step.detail);

  return (
    <Paper variant="outlined" sx={{ borderRadius: 2, overflow: 'hidden' }}>
      <ButtonBase
        disabled={!expandable}
        onClick={() => setOpen((v) => !v)}
        sx={{ width: '100%', justifyContent: 'flex-start', gap: 1, px: 1.5, py: 1, textAlign: 'left' }}
      >
        <StepIcon kind={step.kind} />
        <Typography variant="body2" color="text.secondary" sx={{ flex: 1 }}>
          {step.label}
          {active && '…'}
        </Typography>
        {active ? (
          <Box
            aria-label="in progress"
            sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: 'success.main', animation: `${pulse} 1.2s ease-in-out infinite` }}
          />
        ) : (
          <CheckCircleOutlineIcon sx={{ fontSize: 16, color: 'success.main' }} />
        )}
      </ButtonBase>
      {expandable && (
        <Collapse in={open}>
          <Box
            component="pre"
            sx={{ m: 0, px: 1.5, py: 1, bgcolor: 'grey.50', borderTop: 1, borderColor: 'divider', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
          >
            {step.detail}
          </Box>
        </Collapse>
      )}
    </Paper>
  );
}

/** Genie-style live status: a collapsible timeline of the steps Genie reports while it works. */
export function GenieStatusPanel({ data }: { data: GenieStatusData }) {
  const working = data.status === 'in_progress';
  const failed = data.status !== 'in_progress' && data.status !== 'completed';
  const [expanded, setExpanded] = useState(working);

  // Collapse automatically once Genie finishes; the user can expand it again.
  useEffect(() => {
    setExpanded(working);
  }, [working]);

  return (
    <Box sx={{ mb: 1.5 }}>
      <ButtonBase onClick={() => setExpanded((v) => !v)} sx={{ gap: 1, borderRadius: 1, px: 0.5, py: 0.25 }}>
        {failed ? (
          <ErrorOutlineIcon sx={{ fontSize: 18, color: 'error.main' }} />
        ) : (
          <AutoAwesomeIcon sx={{ fontSize: 18, color: 'secondary.main', animation: working ? `${pulse} 1.6s ease-in-out infinite` : 'none' }} />
        )}
        <Typography variant="body2" fontWeight={600} color="text.secondary">
          {data.title}
        </Typography>
        <Typography variant="caption" color="text.disabled">
          {(data.elapsedMs / 1000).toFixed(0)}s
          {!working && data.steps.length > 0 && ` · ${data.steps.length} step${data.steps.length === 1 ? '' : 's'}`}
        </Typography>
        <ChevronRightIcon
          sx={{ fontSize: 18, color: 'text.secondary', transition: 'transform 150ms', transform: expanded ? 'rotate(90deg)' : 'none' }}
        />
      </ButtonBase>

      <Collapse in={expanded}>
        <Stack spacing={1} sx={{ ml: 1.25, mt: 1, pl: 2, borderLeft: 2, borderColor: 'divider' }}>
          {data.steps.map((step, i) => (
            <StepCard key={`${i}-${step.label}`} step={step} />
          ))}
          {data.deepLink && !working && (
            <Link href={data.deepLink} target="_blank" rel="noreferrer" variant="caption" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
              Open in Databricks <OpenInNewIcon sx={{ fontSize: 14 }} />
            </Link>
          )}
        </Stack>
      </Collapse>
    </Box>
  );
}
