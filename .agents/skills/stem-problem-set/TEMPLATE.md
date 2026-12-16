# Worksheet Template & Design Checklist

## 1. Parameterized LaTeX Worksheet Template

Use this self-contained structure for LuaLaTeX / PDF delivery. Adapt fonts and `babel` locale to the user's language (for Latin + Vietnamese, Cyrillic, or Greek, use `Noto Serif` / `Noto Sans`; for CJK, use `Noto Serif CJK ...`). Add `\usepackage{tikz}` ONLY when a problem requires a self-contained schematic diagram; do NOT add non-standard packages.

```latex
\documentclass[11pt,a4paper]{article}

\usepackage{fontspec}
\usepackage{babel}
\babelprovide[import, main]{<LANGUAGE>} % e.g., vietnamese, english
\babelfont{rm}{Noto Serif}
\babelfont{sf}{Noto Sans}

\usepackage{amsmath, amssymb, mathtools}
\usepackage[a4paper, top=20mm, bottom=22mm, left=20mm, right=20mm, headheight=22pt]{geometry}
\usepackage{xcolor}
\usepackage{booktabs}
\usepackage{tabularx}
\usepackage{fancyhdr}
\usepackage{microtype}
\usepackage{hyperref}
% Uncomment only when diagrams are needed:
% \usepackage{tikz}

\definecolor{primary}{RGB}{22, 66, 124}
\definecolor{subtle}{RGB}{90, 102, 118}
\definecolor{boxbg}{RGB}{241, 245, 250}

\hypersetup{colorlinks=true, linkcolor=primary, urlcolor=primary}
\setlength{\parskip}{6pt plus 2pt minus 1pt}
\setlength{\parindent}{0pt}

\pagestyle{fancy}
\fancyhf{}
\fancyhead[L]{\small\color{subtle}\sffamily <RUNNING_HEADER>}
\fancyhead[R]{\small\color{subtle}\sffamily <ANSWER_FREE_LABEL>}
\fancyfoot[C]{\small\color{subtle}\sffamily <PAGE_LABEL> \thepage}
\renewcommand{\headrulewidth}{0.4pt}
\renewcommand{\headrule}{\hbox to\headwidth{\color{primary!30}\leaders\hrule height \headrulewidth\hfill}}

\newcounter{probnum}
\newcommand{\problem}[1]{%
  \refstepcounter{probnum}%
  \vspace{8pt}%
  \noindent{\sffamily\bfseries\color{primary}<PROBLEM_WORD> \theprobnum.\ #1}\par\nopagebreak\vspace{2pt}%
}
\newcommand{\probpart}[1]{\textbf{(#1)}\ }

\begin{document}
\thispagestyle{plain}

\begin{center}
  {\sffamily\LARGE\bfseries\color{primary} <WORKSHEET_TITLE>}\\[4pt]
  {\sffamily\large\bfseries <UNIT_OR_SET_SUBTITLE>}\\[4pt]
  {\small\color{subtle} <SUBJECT_AND_SERIES_TAG> \quad$\cdot$\quad <ANSWER_FREE_LABEL>}
\end{center}

\vspace{4pt}

% Compact Reference Box (core rule, constants, symbol definitions ONLY - no solutions)
\noindent\colorbox{boxbg}{%
  \parbox{\dimexpr\linewidth-2\fboxsep\relax}{%
    \vspace{4pt}
    {\sffamily\bfseries\color{primary}<REFERENCE_BOX_TITLE>}
    \vspace{4pt}
    \begin{equation*}
      <GOVERNING_RULE_OR_EQUATIONS>
    \end{equation*}
    \small
    \begin{tabularx}{\linewidth}{@{}lX@{}}
      \textbf{<CONSTANTS_LABEL>:} & <STANDARD_CONSTANTS> \\
      \textbf{<DEFAULTS_LABEL>:}  & <DEFAULT_ASSUMPTIONS> \\
      \textbf{<SYMBOLS_LABEL>:}   & <CONCISE_SYMBOL_GLOSSARY>
    \end{tabularx}
    \vspace{4pt}
  }%
}

\vspace{8pt}

% Repeat \problem{<Natural Domain Title>} for N problems across Tiers 1-5
\problem{<Natural Domain Title>}
<Problem stem with realistic numerical or symbolic setup.>

\probpart{a} <First sub-question.>

\probpart{b} <Second sub-question.>

\end{document}
```

## 2. Pre-Delivery Quality Checklist

Reject and fix any draft that violates these checks:

- **Scope bloat:** Reject a single worksheet combining unrelated governing laws or techniques. Split into a sequenced series of single-unit sets.
- **Spoiler or answer leakage:** Reject any final number, worked step, rearranged hint formula, or problem title that copies raw tier labels verbatim.
- **Off-toolkit difficulty inflation:** Reject problems that artificially force unrelated math (e.g., differential equations in an algebraic-law set) or tedious hand statistics instead of deepening mastery of the target unit.
- **Repeated angles or flat difficulty:** Reject sets where >30% of problems are pure plug-in drills or where two problems test the exact same manipulation.
- **Locale, precision, or validity defects:** Reject inconsistent decimal separators/terminology, overly long constants for hand calculation, degenerate inputs (overflow, invalid domains, unphysical magnitudes), or missing required units/conventions.
- **Ambiguous prose topology & LaTeX defects:** Replace verbose, error-prone spatial/network descriptions with a compact `tikz` diagram; never redefine built-in commands (`\subitem`, `\part`); compile with `lualatex` and inspect rendered output for missing glyphs or margin overflow.
