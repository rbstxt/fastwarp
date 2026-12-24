// SPDX-License-Identifier: GPL-3.0-only
// Escaping helpers for source text embedded in generated HTML.

// Inside JavaScript string, template and regular-expression literals, `\/` means the same `/`.
// Adding that backslash therefore prevents the HTML parser from seeing an end tag without
// changing what the JavaScript source means. In comments it is inert.
export const escapeInlineScriptSource = source => String(source).replace(/<\/script/gi, match => `<\\${match.slice(1)}`);

// CSS uses the same rule for escaping a punctuation character inside strings. Outside strings
// the sequence can only occur in a comment or invalid input, where the extra escape is inert.
export const escapeInlineStyleSource = source => String(source).replace(/<\/style/gi, match => `<\\${match.slice(1)}`);

// JSON embedded in an HTML script element must not contain `<`, both because of `</script>`
// and because HTML script text can otherwise start tags or comments.
export const stringifyForInlineScript = value => JSON.stringify(value).replace(/</g, '\\u003c');
