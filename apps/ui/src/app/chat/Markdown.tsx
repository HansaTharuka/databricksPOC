import { Box, Link } from '@mui/material';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Renders assistant answers (Genie returns SQL blocks, tables and links as markdown). */
export function Markdown({ text }: { text: string }) {
  return (
    <Box
      sx={{
        '& p': { my: 0.75 },
        '& p:first-of-type': { mt: 0 },
        '& p:last-of-type': { mb: 0 },
        '& pre': { bgcolor: 'grey.900', color: 'grey.100', p: 1.5, borderRadius: 1, overflowX: 'auto', fontSize: 13 },
        '& code': { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 13 },
        '& :not(pre) > code': { bgcolor: 'grey.200', px: 0.5, borderRadius: 0.5 },
        '& table': { borderCollapse: 'collapse', my: 1, fontSize: 14, display: 'block', overflowX: 'auto' },
        '& th, & td': { border: 1, borderColor: 'divider', px: 1, py: 0.5, textAlign: 'left' },
        '& th': { bgcolor: 'grey.200' },
      }}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <Link href={href} target="_blank" rel="noreferrer">
              {children}
            </Link>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </Box>
  );
}
