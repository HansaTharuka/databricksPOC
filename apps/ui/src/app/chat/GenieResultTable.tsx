import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import TableChartOutlinedIcon from '@mui/icons-material/TableChartOutlined';
import {
  Box,
  ButtonBase,
  Collapse,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { useState } from 'react';
import type { GenieResultTable as ResultTable } from './GenieStatusPanel';

const NUMERIC_TYPE = /^(TINYINT|SMALLINT|INT|INTEGER|BIGINT|LONG|SHORT|BYTE|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i;

/** Integer columns that hold codes rather than quantities: grouping digits would garble them (10001 is a zip, not 10,001). */
const IDENTIFIER_NAME = /(^|_)(id|ids|key|zip|zipcode|postcode|postal|code|year|yr|phone|number|num|no)$/i;

/** Formats numeric strings with thousands separators; leaves everything else as Genie sent it. */
function formatCell(value: string | null, numeric: boolean): string {
  if (value === null) return 'null';
  if (!numeric || value.trim() === '' || Number.isNaN(Number(value))) return value;
  // Keep every digit of integers beyond the safe range.
  if (/^-?\d+$/.test(value) && !Number.isSafeInteger(Number(value))) return value;
  return Number(value).toLocaleString(undefined, { maximumFractionDigits: 6 });
}

/** One Genie query result: rows from genie_get_query_result, with the SQL that produced them. */
export function GenieResultTable({ result, deepLink }: { result: ResultTable; deepLink?: string }) {
  const [showSql, setShowSql] = useState(false);
  const numeric = result.columns.map((c) => Boolean(c.type && NUMERIC_TYPE.test(c.type)));
  // Identifier-like columns keep right alignment but skip number formatting.
  const formatted = result.columns.map((c, i) => numeric[i] && !IDENTIFIER_NAME.test(c.name));
  const rowsLabel =
    result.totalRowCount !== undefined && result.totalRowCount > result.rows.length
      ? `Showing ${result.rows.length.toLocaleString()} of ${result.totalRowCount.toLocaleString()} rows`
      : `${result.rows.length.toLocaleString()} row${result.rows.length === 1 ? '' : 's'}`;

  return (
    <Paper variant="outlined" sx={{ borderRadius: 2, overflow: 'hidden', my: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 1, borderBottom: 1, borderColor: 'divider' }}>
        {result.error ? (
          <ErrorOutlineIcon sx={{ fontSize: 18, color: 'error.main' }} />
        ) : (
          <TableChartOutlinedIcon sx={{ fontSize: 18, color: 'text.secondary' }} />
        )}
        <Typography variant="body2" fontWeight={600} color="text.secondary" sx={{ flex: 1 }}>
          {result.error ? 'Query produced no rows' : rowsLabel}
        </Typography>
        {result.sql && (
          <ButtonBase onClick={() => setShowSql((v) => !v)} sx={{ gap: 0.25, borderRadius: 1, px: 0.5 }}>
            <Typography variant="caption" color="text.secondary">
              SQL
            </Typography>
            <ChevronRightIcon
              sx={{ fontSize: 16, color: 'text.secondary', transition: 'transform 150ms', transform: showSql ? 'rotate(90deg)' : 'none' }}
            />
          </ButtonBase>
        )}
      </Box>

      {result.sql && (
        <Collapse in={showSql}>
          <Box
            component="pre"
            sx={{ m: 0, px: 1.5, py: 1, bgcolor: 'grey.50', borderBottom: 1, borderColor: 'divider', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
          >
            {result.sql}
          </Box>
        </Collapse>
      )}

      {result.error ? (
        <Typography variant="body2" color="error" sx={{ px: 1.5, py: 1 }}>
          {result.error}
        </Typography>
      ) : (
        <TableContainer sx={{ maxHeight: 360 }}>
          <Table size="small" stickyHeader>
            <TableHead>
              <TableRow>
                {result.columns.map((c, i) => (
                  <TableCell key={`${i}-${c.name}`} align={numeric[i] ? 'right' : 'left'} sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                    {c.name}
                    {c.type && (
                      <Typography component="span" variant="caption" color="text.disabled" sx={{ ml: 0.75 }}>
                        {c.type.toLowerCase()}
                      </Typography>
                    )}
                  </TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {result.rows.map((row, r) => (
                <TableRow key={r} hover>
                  {row.map((value, i) => (
                    <TableCell
                      key={i}
                      align={numeric[i] ? 'right' : 'left'}
                      sx={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', color: value === null ? 'text.disabled' : undefined }}
                    >
                      {formatCell(value, formatted[i])}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      {result.truncated && !result.error && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', px: 1.5, py: 0.75, borderTop: 1, borderColor: 'divider' }}>
          Only part of the result is shown here.
          {deepLink && (
            <>
              {' '}
              <a href={deepLink} target="_blank" rel="noreferrer">
                See the full result in Databricks
              </a>
              .
            </>
          )}
        </Typography>
      )}
    </Paper>
  );
}
