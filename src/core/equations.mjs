const NUMBER_PATTERN = /^[\w .-]*$/;
const OUTER_ENV = /^\\begin\{(aligned|gathered|align|gather)\}([\s\S]*)\\end\{\1\}$/;

export function validEquationNumber(value) {
  return typeof value === 'string' && NUMBER_PATTERN.test(value);
}

export function splitEquationRows(body) {
  const rows = [];
  const breaks = [];
  let start = 0;
  let braceDepth = 0;
  let envDepth = 0;
  let i = 0;

  while (i < body.length) {
    const ch = body[i];
    if (ch === '%') {
      const nl = body.indexOf('\n', i);
      i = nl === -1 ? body.length : nl + 1;
      continue;
    }
    if (ch === '\\') {
      const next = body[i + 1];
      if (next === '\\') {
        if (braceDepth === 0 && envDepth === 0) {
          let end = i + 2;
          if (body[end] === '*') end++;
          const spacing = body.slice(end).match(/^\s*\[[^\]]*\]/);
          if (spacing) end += spacing[0].length;
          rows.push(body.slice(start, i));
          breaks.push(body.slice(i, end));
          start = end;
          i = end;
          continue;
        }
        i += 2;
        continue;
      }
      const envMatch = body.slice(i).match(/^\\(begin|end)\s*\{([^}]+)\}/);
      if (envMatch) {
        envDepth += envMatch[1] === 'begin' ? 1 : -1;
        if (envDepth < 0) envDepth = 0;
        i += envMatch[0].length;
        continue;
      }
      // Skip escaped character (e.g. \{, \}, \%).
      i += next ? 2 : 1;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    i++;
  }
  rows.push(body.slice(start));
  return { rows, breaks };
}

export function equationRowNumbers(block) {
  if (Array.isArray(block?.rowNumbers) && block.rowNumbers.every(validEquationNumber)) {
    return block.rowNumbers;
  }
  if (Array.isArray(block?.numbers) && block.numbers.length > 1 && block.numbers.every(validEquationNumber)) {
    return block.numbers;
  }
  return null;
}

function appendTagBeforeComment(row, tag) {
  const trimmed = row.trimEnd();
  const lastLineStart = trimmed.lastIndexOf('\n') + 1;
  for (let j = lastLineStart; j < trimmed.length; j++) {
    if (trimmed[j] === '\\') { j++; continue; }
    if (trimmed[j] === '%') {
      return trimmed.slice(0, j).trimEnd() + tag + ' ' + trimmed.slice(j) + '\n';
    }
  }
  return trimmed + tag;
}

export function equationRenderInfo(block) {
  const latex = typeof block?.latex === 'string' ? block.latex : '';
  const rowNumbers = equationRowNumbers(block);
  if (!rowNumbers || rowNumbers.length <= 1 || !rowNumbers.some(Boolean)) {
    return { latex, inlineTags: false };
  }
  const match = latex.trim().match(OUTER_ENV);
  if (!match) return { latex, inlineTags: false };
  const targetEnv = match[1] === 'gathered' || match[1] === 'gather' ? 'gather' : 'align';
  const { rows, breaks } = splitEquationRows(match[2]);
  if (rows.length === rowNumbers.length + 1 && !rows.at(-1).trim()) {
    rows.pop();
    breaks.pop();
  }
  if (rows.length !== rowNumbers.length) return { latex, inlineTags: false };
  const parts = [];
  for (let i = 0; i < rows.length; i++) {
    const tag = rowNumbers[i] ? ` \\tag{${rowNumbers[i]}}` : ' \\notag';
    parts.push(appendTagBeforeComment(rows[i], tag));
    if (i < breaks.length) parts.push(breaks[i]);
  }
  return {
    latex: `\\begin{${targetEnv}}${parts.join('')}\\end{${targetEnv}}`,
    inlineTags: true,
  };
}
