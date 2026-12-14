"use client";

import { Extension, Node, mergeAttributes, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from "@tiptap/react";
import { useEffect, useId, useRef, useState } from "react";
import katex from "katex";
import type { MathfieldElement } from "mathlive";
import { history, redo, undo } from "@tiptap/pm/history";
import { keymap } from "@tiptap/pm/keymap";

const formulaGroups = [
  {
    name: "Struktur",
    icon: "a/b",
    templates: [
      ["Pecahan", "\\frac{#?}{#?}"],
      ["Pangkat", "{#?}^{#?}"],
      ["Indeks", "{#?}_{#?}"],
      ["Akar kuadrat", "\\sqrt{#?}"],
      ["Akar pangkat n", "\\sqrt[#?]{#?}"],
      ["Logaritma berbasis", "\\log_{#?}\\left(#?\\right)"],
    ],
  },
  {
    name: "Fungsi",
    icon: "log",
    templates: [
      ["Logaritma", "\\log\\left(#?\\right)"],
      ["Logaritma natural", "\\ln\\left(#?\\right)"],
      ["Sinus", "\\sin\\left(#?\\right)"],
      ["Kosinus", "\\cos\\left(#?\\right)"],
      ["Tangen", "\\tan\\left(#?\\right)"],
      ["Nilai mutlak", "\\left|#?\\right|"],
    ],
  },
  {
    name: "Kalkulus",
    icon: "∫",
    templates: [
      ["Integral", "\\int_{#?}^{#?}#?"],
      ["Penjumlahan", "\\sum_{#?}^{#?}#?"],
      ["Limit", "\\lim_{#?}#?"],
    ],
  },
  {
    name: "Kurung dan matriks",
    icon: "[ ]",
    templates: [
      ["Kurung biasa", "\\left(#?\\right)"],
      ["Kurung siku", "\\left[#?\\right]"],
      ["Kurung kurawal", "\\left\\{#?\\right\\}"],
      ["Matriks 2 × 2", "\\begin{pmatrix}#?&#?\\\\#?&#?\\end{pmatrix}"],
    ],
  },
  {
    name: "Simbol",
    icon: "±",
    templates: [
      ["Tambah atau kurang", "\\pm"],
      ["Kali", "\\times"],
      ["Bagi", "\\div"],
      ["Kurang atau sama", "\\le"],
      ["Lebih atau sama", "\\ge"],
      ["Tidak sama", "\\neq"],
      ["Mendekati", "\\approx"],
      ["Pi", "\\pi"],
      ["Teta", "\\theta"],
      ["Alfa", "\\alpha"],
      ["Beta", "\\beta"],
      ["Tak hingga", "\\infty"],
      ["Derajat", "{}^{\\circ}"],
      ["Sebanding dengan", "\\propto"],
      ["Identik", "\\equiv"],
      ["Anggota himpunan", "\\in"],
      ["Bukan anggota himpunan", "\\notin"],
      ["Gabungan", "\\cup"],
      ["Irisan", "\\cap"],
      ["Himpunan kosong", "\\emptyset"],
      ["Untuk semua", "\\forall"],
      ["Terdapat", "\\exists"],
      ["Panah kanan", "\\to"],
      ["Implikasi", "\\Rightarrow"],
      ["Sigma kecil", "\\sigma"],
      ["Delta", "\\Delta"],
      ["Lambda", "\\lambda"],
      ["Omega", "\\omega"],
      ["Mu", "\\mu"],
      ["Turunan parsial", "\\partial"],
    ],
  },
].map(({ name, icon, templates }) => ({
  name,
  icon,
  templates: templates.map(([label, latex]) => ({
    label,
    latex,
    preview: katex.renderToString(latex.replaceAll("#?", "\\square"), {
      throwOnError: false,
      output: "html",
    }),
  })),
}));

const activeMathfields = new WeakMap<HTMLElement, MathfieldElement>();
const pendingKeyboards = new WeakSet<HTMLElement>();

function EquationNodeView({ node, updateAttributes, editor, getPos }: NodeViewProps) {
  const container = useRef<HTMLSpanElement>(null);
  const field = useRef<MathfieldElement | null>(null);
  const updateRef = useRef(updateAttributes);
  const latexRef = useRef(node.attrs.latex || "");

  useEffect(() => {
    updateRef.current = updateAttributes;
  }, [updateAttributes]);

  useEffect(() => {
    latexRef.current = node.attrs.latex || "";
  }, [node.attrs.latex]);

  useEffect(() => {
    let active = true;
    let element: MathfieldElement | null = null;
    const surface = editor.view.dom;
    const onInput = () => {
      if (element) updateRef.current({ latex: element.value });
    };
    const onFocus = () => {
      if (!element) return;
      activeMathfields.set(surface, element);
      if (pendingKeyboards.delete(surface)) window.mathVirtualKeyboard?.show();
    };
    const onMoveOut = (event: Event) => {
      const direction = (event as CustomEvent<{ direction: string }>).detail.direction;
      if (direction !== "forward" && direction !== "backward") return;
      const pos = typeof getPos === "function" ? getPos() : undefined;
      if (pos === undefined) return;
      event.preventDefault();
      editor.commands.focus(direction === "forward" ? pos + node.nodeSize : pos);
    };
    import("mathlive").then(({ MathfieldElement }) => {
      if (!active || !container.current) return;
      MathfieldElement.fontsDirectory = "/mathlive-fonts";
      element = document.createElement("math-field") as MathfieldElement;
      element.setAttribute("aria-label", "Persamaan matematika");
      element.setAttribute("math-virtual-keyboard-policy", "manual");
      element.value = latexRef.current;
      element.addEventListener("input", onInput);
      element.addEventListener("move-out", onMoveOut);
      element.addEventListener("focus", onFocus);
      container.current.appendChild(element);
      field.current = element;

      if (!latexRef.current || /\\placeholder\b/.test(latexRef.current)) {
        requestAnimationFrame(() => {
          if (!active || !element) return;
          element.focus();
          if (latexRef.current) element.executeCommand("moveToNextPlaceholder");
        });
      }
    });

    return () => {
      active = false;
      element?.removeEventListener("input", onInput);
      element?.removeEventListener("move-out", onMoveOut);
      element?.removeEventListener("focus", onFocus);
      if (activeMathfields.get(surface) === element) activeMathfields.delete(surface);
      element?.remove();
      field.current = null;
    };
  }, [editor, getPos, node.nodeSize]);

  useEffect(() => {
    if (field.current && field.current.value !== (node.attrs.latex || "")) {
      field.current.setValue(node.attrs.latex || "", { silenceNotifications: true });
    }
  }, [node.attrs.latex]);

  const isBlock = node.type.name === "equationBlock";

  return (
    <NodeViewWrapper
      as={isBlock ? "div" : "span"}
      className={`equation-math-box ${isBlock ? "is-block" : "is-inline"}`}
      contentEditable={false}
    >
      <span ref={container} className="equation-math-container" />
    </NodeViewWrapper>
  );
}

const Equation = Node.create({
  name: "equation",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return { latex: { default: "" } };
  },
  parseHTML() {
    return [{ tag: "span[data-equation]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-equation": "" })];
  },
  addNodeView() {
    return ReactNodeViewRenderer(EquationNodeView, {
      stopEvent: ({ event }) => (event.target as HTMLElement).closest("math-field, button, input") !== null,
    });
  },
  addKeyboardShortcuts() {
    return {
      "Alt-=": () => this.editor.commands.insertContent({ type: "equation", attrs: { latex: "" } }),
    };
  },
});

const EquationBlock = Equation.extend({
  name: "equationBlock",
  group: "block",
  inline: false,
  addKeyboardShortcuts() {
    return {};
  },
});

const History = Extension.create({
  name: "customHistory",
  addProseMirrorPlugins() {
    return [history(), keymap({ "Mod-z": undo, "Mod-Shift-z": redo, "Mod-y": redo })];
  },
});

export function docToText(node: JSONContent): string {
  if (node.type === "equation" || node.type === "equationBlock") {
    return node.type === "equationBlock"
      ? `$$${String(node.attrs?.latex || "")}$$`
      : `$${String(node.attrs?.latex || "")}$`;
  }
  if (node.type === "text") return node.text || "";
  if (node.type === "hardBreak") return "\n";
  const parts = (node.content || []).map(docToText);
  if (node.type === "doc" || node.type === "bulletList" || node.type === "orderedList") {
    return parts.join("\n");
  }
  if (node.type === "paragraph" || node.type === "heading" || node.type === "listItem") {
    return parts.join("");
  }
  return parts.join("\n");
}

function FormulaRibbon({ id, compact, onInsert, onBlock, onKeyboard }: {
  id: string;
  compact: boolean;
  onInsert: (latex: string) => void;
  onBlock: () => void;
  onKeyboard: () => void;
}) {
  const [group, setGroup] = useState(0);

  return (
    <div id={id} className="bank-formula-ribbon" role="region" aria-label="Simbol rumus">
      <div className="bank-formula-groups" role="group" aria-label="Kategori rumus">
        {formulaGroups.map((item, index) => (
          <button
            key={item.name}
            type="button"
            aria-pressed={group === index}
            aria-label={item.name}
            title={item.name}
            onClick={() => setGroup(index)}
          >
            {item.icon}
          </button>
        ))}
        {!compact && (
          <button type="button" aria-label="Rumus pada baris terpisah" title="Rumus pada baris terpisah" onClick={onBlock}>▤</button>
        )}
        <button type="button" aria-label="Papan ketik matematika" title="Papan ketik matematika" onClick={onKeyboard}>
          <span aria-hidden="true">⌨︎</span>
        </button>
      </div>
      <div className="bank-formula-symbols" role="group" aria-label={formulaGroups[group].name}>
        {formulaGroups[group].templates.map(template => (
          <button
            key={template.label}
            type="button"
            aria-label={template.label}
            title={template.label}
            onMouseDown={event => event.preventDefault()}
            onClick={() => onInsert(template.latex)}
          >
            <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: template.preview }} />
          </button>
        ))}
      </div>
    </div>
  );
}

export default function EquationEditor({
  value,
  onChange,
  label,
  disabled = false,
  onImageClick,
  imageDisabled = false,
  compact = false,
}: {
  value: JSONContent;
  onChange: (doc: JSONContent) => void;
  label: string;
  disabled?: boolean;
  onImageClick?: () => void;
  imageDisabled?: boolean;
  compact?: boolean;
}) {
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const [showFormulas, setShowFormulas] = useState(false);
  const panelId = useId();

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        undoRedo: false,
      }),
      History,
      Equation,
      EquationBlock,
    ],
    content: value,
    editorProps: {
      handleDOMEvents: {
        focus: view => {
          activeMathfields.delete(view.dom);
          return false;
        },
        pointerdown: (view, event) => {
          if (!(event.target instanceof Element && event.target.closest("math-field"))) {
            activeMathfields.delete(view.dom);
          }
          return false;
        },
      },
      attributes: {
        "aria-label": label,
        class: "equation-prose",
        role: "textbox",
        "aria-multiline": "true",
        "aria-placeholder": compact ? "Tulis pilihan jawaban" : "Klik di sini atau tekan Tab untuk mulai mengetik soal.",
        "data-placeholder": compact ? `Tulis ${label.toLowerCase()}…` : "Klik di sini untuk mulai mengetik soal…",
      },
    },
    onUpdate: ({ editor: current }) => onChangeRef.current(current.getJSON()),
  });

  useEffect(() => {
    if (editor && JSON.stringify(editor.getJSON()) !== JSON.stringify(value)) {
      editor.commands.setContent(value, { emitUpdate: false });
    }
  }, [editor, value]);

  useEffect(() => {
    editor?.setEditable(!disabled, false);
  }, [editor, disabled]);

  function insertEquation(latex = "", block = false) {
    if (!editor) return;
    activeMathfields.delete(editor.view.dom);
    return editor.chain().focus().insertContent({
      type: block ? "equationBlock" : "equation",
      attrs: { latex: latex.replaceAll("#?", "\\placeholder{}") },
    }).run();
  }

  function insertSymbol(latex: string) {
    const field = editor && activeMathfields.get(editor.view.dom);
    if (field?.isConnected) {
      field.focus();
      field.insert(latex, { format: "latex", selectionMode: "placeholder" });
      return;
    }
    insertEquation(latex);
  }

  function showKeyboard() {
    if (!editor) return;
    const surface = editor.view.dom;
    const field = activeMathfields.get(surface);
    if (field?.isConnected) {
      field.focus();
      window.mathVirtualKeyboard?.show();
    } else {
      pendingKeyboards.add(surface);
      if (!insertEquation()) pendingKeyboards.delete(surface);
    }
  }

  return (
    <div className={compact ? "bank-editor-shell bank-editor-compact" : "bank-editor-shell"}>
      {compact && <EditorContent editor={editor} />}
      {/* Integrated WYSIWYG & Math Toolbar matching user mockup */}
      <div className="bank-editor-toolbar" role="toolbar" aria-label={compact ? `Toolbar ${label.toLowerCase()}` : "Toolbar editor pertanyaan"}>
        {!compact && (<>
          {/* Format Dropdown */}
          <select
            className="bank-toolbar-select"
            value={
              editor?.isActive("heading", { level: 2 })
                ? "h2"
                : editor?.isActive("heading", { level: 3 })
                ? "h3"
                : "paragraph"
            }
            onChange={(e) => {
              const val = e.target.value;
              if (val === "h2") editor?.chain().focus().toggleHeading({ level: 2 }).run();
              else if (val === "h3") editor?.chain().focus().toggleHeading({ level: 3 }).run();
              else editor?.chain().focus().setParagraph().run();
            }}
            disabled={disabled}
          >
            <option value="paragraph">Paragraf</option>
            <option value="h2">Judul 2</option>
            <option value="h3">Judul 3</option>
          </select>

          <span className="bank-toolbar-divider" aria-hidden="true" />

          {/* Text Styling: B, I, U */}
          <button
            type="button"
            disabled={disabled}
            className={`bank-toolbar-btn ${editor?.isActive("bold") ? "active" : ""}`}
            title="Tebal (Ctrl+B)"
            aria-label="Tebal"
            onClick={() => editor?.chain().focus().toggleBold().run()}
          >
            <strong>B</strong>
          </button>

          <button
            type="button"
            disabled={disabled}
            className={`bank-toolbar-btn ${editor?.isActive("italic") ? "active" : ""}`}
            title="Miring (Ctrl+I)"
            aria-label="Miring"
            onClick={() => editor?.chain().focus().toggleItalic().run()}
          >
            <em>I</em>
          </button>

          <button
            type="button"
            disabled={disabled}
            className={`bank-toolbar-btn ${editor?.isActive("underline") ? "active" : ""}`}
            title="Garis Bawah (Ctrl+U)"
            aria-label="Garis Bawah"
            onClick={() => editor?.chain().focus().toggleUnderline().run()}
          >
            <u>U</u>
          </button>

          <span className="bank-toolbar-divider" aria-hidden="true" />

          {/* Lists */}
          <button
            type="button"
            disabled={disabled}
            className={`bank-toolbar-btn ${editor?.isActive("bulletList") ? "active" : ""}`}
            title="Daftar Poin"
            aria-label="Daftar Poin"
            onClick={() => editor?.chain().focus().toggleBulletList().run()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="8" y1="6" x2="21" y2="6" />
              <line x1="8" y1="12" x2="21" y2="12" />
              <line x1="8" y1="18" x2="21" y2="18" />
              <circle cx="3.5" cy="6" r="1.5" fill="currentColor" />
              <circle cx="3.5" cy="12" r="1.5" fill="currentColor" />
              <circle cx="3.5" cy="18" r="1.5" fill="currentColor" />
            </svg>
          </button>

          <button
            type="button"
            disabled={disabled}
            className={`bank-toolbar-btn ${editor?.isActive("orderedList") ? "active" : ""}`}
            title="Daftar Bernomor"
            aria-label="Daftar Bernomor"
            onClick={() => editor?.chain().focus().toggleOrderedList().run()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="10" y1="6" x2="21" y2="6" />
              <line x1="10" y1="12" x2="21" y2="12" />
              <line x1="10" y1="18" x2="21" y2="18" />
              <path d="M4 6h2M5 6v6m-1 0h2m-2 6h2" />
            </svg>
          </button>

          <span className="bank-toolbar-divider" aria-hidden="true" />
        </>)}

        {/* Image Attachment Button */}
        {onImageClick && (
          <button
            type="button"
            disabled={disabled || imageDisabled}
            className="bank-toolbar-btn"
            title="Sisipkan Gambar"
            aria-label="Sisipkan Gambar"
            onClick={onImageClick}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <polyline points="21 15 16 10 5 21" />
            </svg>
            {compact && "Gambar"}
          </button>
        )}

        <div className="bank-formula-trigger">
          <button
            type="button"
            disabled={disabled || !editor}
            className="bank-toolbar-btn bank-insert-formula"
            title="Equation (Alt+=)"
            onClick={() => {
              insertEquation();
              setShowFormulas(true);
            }}
          >
            <span className="bank-formula-glyph" aria-hidden="true">e</span>
            <span>Equation</span>
          </button>
          <button
            type="button"
            disabled={disabled || !editor}
            className="bank-toolbar-btn bank-formula-toggle"
            aria-label="Tampilkan simbol rumus"
            title="Tampilkan simbol rumus"
            aria-expanded={showFormulas && !disabled}
            aria-controls={showFormulas && !disabled ? panelId : undefined}
            onClick={() => setShowFormulas(open => !open)}
          >
            <span aria-hidden="true">⌄</span>
          </button>
        </div>
      </div>

      {showFormulas && !disabled && (
        <FormulaRibbon
          id={panelId}
          compact={compact}
          onInsert={insertSymbol}
          onBlock={() => insertEquation("", true)}
          onKeyboard={showKeyboard}
        />
      )}

      {!compact && <EditorContent editor={editor} />}
    </div>
  );
}
