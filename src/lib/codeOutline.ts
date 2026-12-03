import type { Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";

export type OutlineSymbolKind =
  | "heading"
  | "function"
  | "method"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "const"
  | "section"
  | "property";

export interface OutlineHeading {
  level: number;
  text: string;
  id: string;
  lineNumber: number;
  kind?: OutlineSymbolKind;
  detail?: string;
}

const MAX_OUTLINE_ITEMS = 500;
const MINIFIED_CHAR_THRESHOLD = 50_000;
const MINIFIED_MAX_LINES = 5;

function getExt(filePath: string): string {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  const idx = base.lastIndexOf(".");
  return idx >= 0 ? base.slice(idx + 1) : "";
}

function collapseWs(raw: string, maxLen = 64): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function stripQuotes(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function sliceNode(doc: Text, node: SyntaxNode): string {
  return doc.sliceString(node.from, node.to);
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    out.push(child);
  }
  return out;
}

function firstDirectChild(node: SyntaxNode, names: string | string[]): SyntaxNode | null {
  const list = Array.isArray(names) ? names : [names];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (list.includes(child.name)) return child;
  }
  return null;
}

function isLikelyMinified(sourceLength: number, lineCount: number): boolean {
  return sourceLength > MINIFIED_CHAR_THRESHOLD && lineCount <= MINIFIED_MAX_LINES;
}

class OutlineBuilder {
  items: OutlineHeading[] = [];
  private doc: Text;

  constructor(doc: Text) {
    this.doc = doc;
  }

  get full(): boolean {
    return this.items.length >= MAX_OUTLINE_ITEMS;
  }

  push(
    pos: number,
    text: string,
    kind: OutlineSymbolKind,
    level: number,
    detail?: string
  ) {
    if (this.full) return;
    const clean = collapseWs(text);
    if (!clean) return;
    const clampedPos = Math.max(0, Math.min(pos, this.doc.length));
    const lineNumber = this.doc.lineAt(clampedPos).number;
    this.items.push({
      id: `sym-${this.items.length}`,
      text: clean,
      kind,
      level: Math.max(1, Math.min(4, level)),
      lineNumber,
      detail: detail ? collapseWs(detail, 32) : undefined,
    });
  }
}

// --- 1. JavaScript / TypeScript / JSX / TSX ---

const REACT_FN_WRAPPERS = new Set([
  "forwardRef",
  "memo",
  "lazy",
  "defineComponent",
  "defineAsyncComponent",
  "observer",
]);

const COMPONENT_CONST_WRAPPERS = new Set([
  "createContext",
  "defineStore",
  "createSlice",
  "create",
]);

function extractJsTs(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitClassBody = (body: SyntaxNode, level: number) => {
    for (let child = body.firstChild; child && !builder.full; child = child.nextSibling) {
      if (child.name === "MethodDeclaration") {
        const prop = firstDirectChild(child, ["PropertyDefinition", "PrivatePropertyDefinition"]);
        if (!prop) continue;
        const name = sliceNode(doc, prop);
        const kids = directChildren(child);
        const getter = kids.some((k) => k.name === "get");
        const setter = kids.some((k) => k.name === "set");
        const prefix = getter ? "get " : setter ? "set " : "";
        builder.push(prop.from, `${prefix}${name}`, "method", level);
      } else if (child.name === "PropertyDeclaration") {
        const prop = firstDirectChild(child, ["PropertyDefinition", "PrivatePropertyDefinition"]);
        if (!prop) continue;
        const hasFn = Boolean(firstDirectChild(child, ["ArrowFunction", "FunctionExpression"]));
        if (hasFn) {
          builder.push(prop.from, sliceNode(doc, prop), "method", level);
        }
      }
    }
  };

  const classifyCallInitializer = (callNode: SyntaxNode): OutlineSymbolKind | null => {
    const callee = callNode.firstChild;
    if (!callee) return null;
    const calleeText = sliceNode(doc, callee).trim();
    const lastSeg = calleeText.split(".").pop() ?? calleeText;
    if (REACT_FN_WRAPPERS.has(lastSeg)) return "function";
    if (COMPONENT_CONST_WRAPPERS.has(lastSeg)) return "const";
    return null;
  };

  const visitVariableDecl = (node: SyntaxNode, level: number, isExported: boolean) => {
    const kids = directChildren(node);
    for (let i = 0; i < kids.length && !builder.full; i++) {
      const k = kids[i]!;
      if (k.name !== "VariableDefinition") continue;
      const name = sliceNode(doc, k);
      // Scan forward until comma/semicolon for initializer expression
      let initNode: SyntaxNode | null = null;
      let sawEquals = false;
      for (let j = i + 1; j < kids.length; j++) {
        const next = kids[j]!;
        if (next.name === "," || next.name === ";") break;
        if (next.name === "Equals") {
          sawEquals = true;
          continue;
        }
        if (sawEquals) {
          initNode = next;
          break;
        }
      }
      if (!initNode) {
        if (isExported) builder.push(k.from, name, "const", level);
        continue;
      }
      if (initNode.name === "ArrowFunction" || initNode.name === "FunctionExpression") {
        builder.push(k.from, name, "function", level);
      } else if (initNode.name === "ClassExpression") {
        builder.push(k.from, name, "class", level);
        const body = firstDirectChild(initNode, "ClassBody");
        if (body) visitClassBody(body, level + 1);
      } else if (initNode.name === "CallExpression") {
        const kind = classifyCallInitializer(initNode);
        if (kind) {
          builder.push(k.from, name, kind, level);
        } else if (isExported) {
          builder.push(k.from, name, "const", level);
        }
      } else if (isExported) {
        builder.push(k.from, name, "const", level);
      }
    }
  };

  const visitStatement = (node: SyntaxNode, level: number, isExported: boolean) => {
    if (builder.full) return;
    switch (node.name) {
      case "ExportDeclaration": {
        for (let child = node.firstChild; child && !builder.full; child = child.nextSibling) {
          visitStatement(child, level, true);
        }
        return;
      }
      case "ClassDeclaration": {
        const nameNode = firstDirectChild(node, "VariableDefinition");
        const name = nameNode ? sliceNode(doc, nameNode) : isExported ? "default" : "";
        if (name) {
          builder.push(nameNode?.from ?? node.from, name, "class", level);
          const body = firstDirectChild(node, "ClassBody");
          if (body) visitClassBody(body, level + 1);
        }
        return;
      }
      case "InterfaceDeclaration": {
        const nameNode = firstDirectChild(node, "TypeDefinition");
        if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "interface", level);
        return;
      }
      case "TypeAliasDeclaration": {
        const nameNode = firstDirectChild(node, "TypeDefinition");
        if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "type", level);
        return;
      }
      case "EnumDeclaration": {
        const nameNode = firstDirectChild(node, "TypeDefinition");
        if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "enum", level);
        return;
      }
      case "FunctionDeclaration": {
        const nameNode = firstDirectChild(node, "VariableDefinition");
        const name = nameNode ? sliceNode(doc, nameNode) : isExported ? "default" : "";
        if (name) builder.push(nameNode?.from ?? node.from, name, "function", level);
        return;
      }
      case "VariableDeclaration": {
        visitVariableDecl(node, level, isExported);
        return;
      }
      case "NamespaceDeclaration":
      case "ModuleDeclaration": {
        const nameNode = firstDirectChild(node, ["VariableDefinition", "String"]);
        if (nameNode) {
          builder.push(nameNode.from, stripQuotes(sliceNode(doc, nameNode)), "section", level);
          const block = firstDirectChild(node, "Block");
          if (block) {
            for (let child = block.firstChild; child && !builder.full; child = child.nextSibling) {
              visitStatement(child, level + 1, false);
            }
          }
        }
        return;
      }
    }
  };

  for (let child = root.firstChild; child && !builder.full; child = child.nextSibling) {
    visitStatement(child, 1, false);
  }
}

// --- 2. Go ---

function extractGo(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitTypeSpec = (spec: SyntaxNode) => {
    const nameNode = firstDirectChild(spec, "DefName");
    if (!nameNode) return;
    const name = sliceNode(doc, nameNode);
    if (firstDirectChild(spec, "StructType")) {
      builder.push(nameNode.from, name, "class", 1, "struct");
    } else if (firstDirectChild(spec, "InterfaceType")) {
      builder.push(nameNode.from, name, "interface", 1);
    } else {
      builder.push(nameNode.from, name, "type", 1);
    }
  };

  const extractReceiver = (paramsNode: SyntaxNode): string => {
    const param = firstDirectChild(paramsNode, "Parameter");
    if (!param) return "";
    // Receiver parameter may be `s *Server` or `*Server`
    const kids = directChildren(param);
    if (kids.length >= 2) {
      return sliceNode(doc, kids[kids.length - 1]!).trim();
    }
    return sliceNode(doc, param).trim();
  };

  for (let child = root.firstChild; child && !builder.full; child = child.nextSibling) {
    if (child.name === "TypeDecl") {
      const specList = firstDirectChild(child, "SpecList");
      if (specList) {
        for (let s = specList.firstChild; s && !builder.full; s = s.nextSibling) {
          if (s.name === "TypeSpec") visitTypeSpec(s);
        }
      } else {
        const spec = firstDirectChild(child, "TypeSpec");
        if (spec) visitTypeSpec(spec);
      }
    } else if (child.name === "FunctionDecl") {
      const nameNode = firstDirectChild(child, "DefName");
      if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "function", 1);
    } else if (child.name === "MethodDecl") {
      const paramsNode = firstDirectChild(child, "Parameters");
      const nameNode = firstDirectChild(child, "FieldName");
      if (nameNode) {
        const recv = paramsNode ? extractReceiver(paramsNode) : "";
        builder.push(nameNode.from, sliceNode(doc, nameNode), "method", 1, recv || undefined);
      }
    }
  }
}

// --- 3. Python ---

function extractPython(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitBlock = (container: SyntaxNode, level: number) => {
    for (let child = container.firstChild; child && !builder.full; child = child.nextSibling) {
      let target = child;
      if (target.name === "DecoratedStatement") {
        const inner = firstDirectChild(target, ["ClassDefinition", "FunctionDefinition"]);
        if (!inner) continue;
        target = inner;
      }
      if (target.name === "ClassDefinition") {
        const nameNode = firstDirectChild(target, "VariableName");
        if (nameNode) {
          builder.push(nameNode.from, sliceNode(doc, nameNode), "class", level);
          const body = firstDirectChild(target, "Body");
          if (body) visitBlock(body, level + 1);
        }
      } else if (target.name === "FunctionDefinition") {
        const nameNode = firstDirectChild(target, "VariableName");
        if (nameNode) {
          builder.push(
            nameNode.from,
            sliceNode(doc, nameNode),
            level > 1 ? "method" : "function",
            level
          );
        }
      }
    }
  };

  visitBlock(root, 1);
}

// --- 4. Rust ---

function extractRust(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitContainer = (container: SyntaxNode, level: number) => {
    for (let child = container.firstChild; child && !builder.full; child = child.nextSibling) {
      switch (child.name) {
        case "ModItem": {
          const nameNode = firstDirectChild(child, ["BoundIdentifier", "Identifier"]);
          if (nameNode) {
            builder.push(nameNode.from, `mod ${sliceNode(doc, nameNode)}`, "section", level);
            const body = firstDirectChild(child, "DeclarationList");
            if (body) visitContainer(body, level + 1);
          }
          break;
        }
        case "StructItem": {
          const nameNode = firstDirectChild(child, "TypeIdentifier");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "class", level);
          break;
        }
        case "EnumItem": {
          const nameNode = firstDirectChild(child, "TypeIdentifier");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "enum", level);
          break;
        }
        case "TypeItem": {
          const nameNode = firstDirectChild(child, "TypeIdentifier");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "type", level);
          break;
        }
        case "TraitItem": {
          const nameNode = firstDirectChild(child, "TypeIdentifier");
          if (nameNode) {
            builder.push(nameNode.from, sliceNode(doc, nameNode), "interface", level);
            const body = firstDirectChild(child, "DeclarationList");
            if (body) visitContainer(body, level + 1);
          }
          break;
        }
        case "ImplItem": {
          const body = firstDirectChild(child, "DeclarationList");
          const headerEnd = body ? body.from : child.to;
          const header = collapseWs(doc.sliceString(child.from, headerEnd), 48);
          builder.push(child.from, header || "impl", "section", level);
          if (body) visitContainer(body, level + 1);
          break;
        }
        case "FunctionItem": {
          const nameNode = firstDirectChild(child, "BoundIdentifier");
          if (nameNode) {
            builder.push(
              nameNode.from,
              sliceNode(doc, nameNode),
              level > 1 ? "method" : "function",
              level
            );
          }
          break;
        }
        case "MacroDefinition": {
          const nameNode = firstDirectChild(child, ["BoundIdentifier", "Identifier"]);
          if (nameNode) {
            builder.push(nameNode.from, `${sliceNode(doc, nameNode)}!`, "function", level);
          }
          break;
        }
      }
    }
  };

  visitContainer(root, 1);
}

// --- 5. Java ---

function extractJava(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitContainer = (container: SyntaxNode, level: number) => {
    for (let child = container.firstChild; child && !builder.full; child = child.nextSibling) {
      switch (child.name) {
        case "ClassDeclaration":
        case "RecordDeclaration": {
          const nameNode = firstDirectChild(child, "Definition");
          if (nameNode) {
            builder.push(nameNode.from, sliceNode(doc, nameNode), "class", level);
            const body = firstDirectChild(child, "ClassBody");
            if (body) visitContainer(body, level + 1);
          }
          break;
        }
        case "InterfaceDeclaration": {
          const nameNode = firstDirectChild(child, "Definition");
          if (nameNode) {
            builder.push(nameNode.from, sliceNode(doc, nameNode), "interface", level);
            const body = firstDirectChild(child, "InterfaceBody");
            if (body) visitContainer(body, level + 1);
          }
          break;
        }
        case "EnumDeclaration": {
          const nameNode = firstDirectChild(child, "Definition");
          if (nameNode) {
            builder.push(nameNode.from, sliceNode(doc, nameNode), "enum", level);
            const body = firstDirectChild(child, "EnumBody");
            if (body) visitContainer(body, level + 1);
          }
          break;
        }
        case "ConstructorDeclaration":
        case "MethodDeclaration": {
          const nameNode = firstDirectChild(child, "Definition");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "method", level);
          break;
        }
      }
    }
  };

  visitContainer(root, 1);
}

// --- 6. C / C++ ---

function findCppFunctionName(node: SyntaxNode, doc: Text): { name: string; pos: number } | null {
  let cur: SyntaxNode | null = node;
  let guard = 0;
  while (cur && guard++ < 8) {
    if (cur.name === "FunctionDeclarator") {
      const target = cur.firstChild;
      if (!target) return null;
      return { name: sliceNode(doc, target), pos: target.from };
    }
    const next = firstDirectChild(cur, [
      "FunctionDeclarator",
      "PointerDeclarator",
      "ReferenceDeclarator",
      "ParenthesizedDeclarator",
    ]);
    cur = next;
  }
  return null;
}

function extractCpp(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitContainer = (container: SyntaxNode, level: number) => {
    for (let child = container.firstChild; child && !builder.full; child = child.nextSibling) {
      switch (child.name) {
        case "NamespaceDefinition": {
          const nameNode = firstDirectChild(child, ["Identifier", "NamespaceIdentifier"]);
          const name = nameNode ? sliceNode(doc, nameNode) : "(anonymous)";
          builder.push(nameNode?.from ?? child.from, `namespace ${name}`, "section", level);
          const body = firstDirectChild(child, ["CompoundStatement", "DeclarationList"]);
          if (body) visitContainer(body, level + 1);
          break;
        }
        case "ClassSpecifier":
        case "StructSpecifier": {
          const body = firstDirectChild(child, "FieldDeclarationList");
          if (!body) break;
          const nameNode = firstDirectChild(child, "TypeIdentifier");
          if (nameNode) {
            builder.push(nameNode.from, sliceNode(doc, nameNode), "class", level);
            visitContainer(body, level + 1);
          }
          break;
        }
        case "EnumSpecifier": {
          if (!firstDirectChild(child, "EnumeratorList")) break;
          const nameNode = firstDirectChild(child, "TypeIdentifier");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "enum", level);
          break;
        }
        case "FunctionDefinition": {
          const fn = findCppFunctionName(child, doc);
          if (fn) {
            builder.push(fn.pos, fn.name, level > 1 ? "method" : "function", level);
          }
          break;
        }
        case "Declaration":
        case "FieldDeclaration":
        case "TemplateDeclaration": {
          // Unwrap struct/class/template definitions embedded inside declarations
          const inner = firstDirectChild(child, [
            "ClassSpecifier",
            "StructSpecifier",
            "EnumSpecifier",
            "FunctionDefinition",
          ]);
          if (inner) {
            visitContainer(child, level);
          }
          break;
        }
      }
    }
  };

  visitContainer(root, 1);
}

// --- 7. PHP ---

function extractPhp(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitContainer = (container: SyntaxNode, level: number) => {
    for (let child = container.firstChild; child && !builder.full; child = child.nextSibling) {
      switch (child.name) {
        case "ClassDeclaration":
        case "TraitDeclaration": {
          const nameNode = firstDirectChild(child, "Name");
          if (nameNode) {
            builder.push(nameNode.from, sliceNode(doc, nameNode), "class", level);
            const body = firstDirectChild(child, "DeclarationList");
            if (body) visitContainer(body, level + 1);
          }
          break;
        }
        case "InterfaceDeclaration": {
          const nameNode = firstDirectChild(child, "Name");
          if (nameNode) {
            builder.push(nameNode.from, sliceNode(doc, nameNode), "interface", level);
            const body = firstDirectChild(child, "DeclarationList");
            if (body) visitContainer(body, level + 1);
          }
          break;
        }
        case "EnumDeclaration": {
          const nameNode = firstDirectChild(child, "Name");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "enum", level);
          break;
        }
        case "MethodDeclaration": {
          const nameNode = firstDirectChild(child, "Name");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "method", level);
          break;
        }
        case "FunctionDefinition": {
          const nameNode = firstDirectChild(child, "Name");
          if (nameNode) builder.push(nameNode.from, sliceNode(doc, nameNode), "function", level);
          break;
        }
      }
    }
  };

  visitContainer(root, 1);
}

// --- 8. CSS / Less / Sass ---

function extractCss(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitBlock = (container: SyntaxNode, level: number) => {
    for (let child = container.firstChild; child && !builder.full; child = child.nextSibling) {
      if (child.name === "RuleSet") {
        const block = firstDirectChild(child, "Block");
        const selectorEnd = block ? block.from : child.to;
        const selector = collapseWs(doc.sliceString(child.from, selectorEnd), 56);
        if (selector) {
          builder.push(child.from, selector, "section", level);
        }
      } else if (
        child.name === "MediaStatement" ||
        child.name === "SupportsStatement" ||
        child.name === "LayerStatement" ||
        child.name === "ContainerStatement"
      ) {
        const block = firstDirectChild(child, "Block");
        const headerEnd = block ? block.from : child.to;
        const header = collapseWs(doc.sliceString(child.from, headerEnd), 56);
        if (header) {
          builder.push(child.from, header, "section", level);
          if (block && level < 3) visitBlock(block, level + 1);
        }
      } else if (child.name === "KeyframesStatement") {
        const nameNode = firstDirectChild(child, "KeyframeName");
        if (nameNode) {
          builder.push(child.from, `@keyframes ${sliceNode(doc, nameNode)}`, "function", level);
        }
      }
    }
  };

  visitBlock(root, 1);
}

// --- 9. JSON ---

function extractJson(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitObject = (obj: SyntaxNode, level: number) => {
    for (let child = obj.firstChild; child && !builder.full; child = child.nextSibling) {
      if (child.name !== "Property") continue;
      const nameNode = firstDirectChild(child, "PropertyName");
      if (!nameNode) continue;
      const key = stripQuotes(sliceNode(doc, nameNode));
      builder.push(nameNode.from, key, "property", level);
      if (level < 2) {
        const nestedObj = firstDirectChild(child, "Object");
        if (nestedObj) visitObject(nestedObj, level + 1);
      }
    }
  };

  const topObj = firstDirectChild(root, "Object");
  if (topObj) {
    visitObject(topObj, 1);
  }
}

// --- 10. YAML ---

function extractYaml(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const visitMapping = (mapping: SyntaxNode, level: number) => {
    for (let child = mapping.firstChild; child && !builder.full; child = child.nextSibling) {
      if (child.name !== "Pair") continue;
      const keyNode = firstDirectChild(child, "Key");
      if (!keyNode) continue;
      const key = stripQuotes(sliceNode(doc, keyNode));
      builder.push(keyNode.from, key, "property", level);
      if (level < 2) {
        const nested = firstDirectChild(child, "BlockMapping");
        if (nested) visitMapping(nested, level + 1);
      }
    }
  };

  const visitStream = (node: SyntaxNode) => {
    for (let child = node.firstChild; child && !builder.full; child = child.nextSibling) {
      if (child.name === "BlockMapping") {
        visitMapping(child, 1);
      } else if (child.name === "Document" || child.name === "Stream") {
        visitStream(child);
      }
    }
  };

  visitStream(root);
}

// --- 11. HTML / XML / Vue / Svelte ---

const HTML_LANDMARKS = new Set([
  "header",
  "nav",
  "main",
  "section",
  "article",
  "aside",
  "footer",
  "script",
  "style",
  "template",
]);

function extractHtml(root: SyntaxNode, doc: Text, builder: OutlineBuilder) {
  const readAttr = (openTag: SyntaxNode, attrName: string): string => {
    for (let child = openTag.firstChild; child; child = child.nextSibling) {
      if (child.name !== "Attribute") continue;
      const nameNode = firstDirectChild(child, "AttributeName");
      if (!nameNode || sliceNode(doc, nameNode).toLowerCase() !== attrName) continue;
      const valNode = firstDirectChild(child, ["AttributeValue", "UnquotedAttributeValue"]);
      if (valNode) return stripQuotes(sliceNode(doc, valNode));
    }
    return "";
  };

  const readElementText = (el: SyntaxNode): string => {
    const parts: string[] = [];
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.name === "Text") {
        parts.push(sliceNode(doc, child));
      }
    }
    return collapseWs(parts.join(" "), 56);
  };

  const visitNodes = (container: SyntaxNode, level: number) => {
    for (let child = container.firstChild; child && !builder.full; child = child.nextSibling) {
      if (child.name !== "Element") {
        if (child.name === "ScriptElement") {
          builder.push(child.from, "<script>", "section", level);
        } else if (child.name === "StyleElement") {
          builder.push(child.from, "<style>", "section", level);
        }
        continue;
      }
      const openTag = firstDirectChild(child, "OpenTag");
      if (!openTag) continue;
      const tagNode = firstDirectChild(openTag, "TagName");
      if (!tagNode) continue;
      const tag = sliceNode(doc, tagNode).toLowerCase();
      const id = readAttr(openTag, "id");

      let nextLevel = level;
      if (/^h[1-4]$/.test(tag)) {
        const text = readElementText(child) || `<${tag}>`;
        builder.push(child.from, text, "heading", Math.min(4, Number(tag[1])));
      } else if (HTML_LANDMARKS.has(tag) || id) {
        const label = id ? `${tag}#${id}` : `<${tag}>`;
        builder.push(child.from, label, "section", level);
        nextLevel = Math.min(3, level + 1);
      }

      if (level <= 4) {
        visitNodes(child, nextLevel);
      }
    }
  };

  visitNodes(root, 1);
}

// --- Tree Dispatcher ---

export function extractCodeOutlineFromTree(
  tree: Tree,
  doc: Text,
  filePath: string
): OutlineHeading[] {
  if (!tree || tree.length === 0 || isLikelyMinified(doc.length, doc.lines)) {
    return [];
  }

  const root = tree.topNode;
  const rootName = root.name;
  const ext = getExt(filePath);
  const builder = new OutlineBuilder(doc);

  if (
    ext === "go" ||
    (rootName === "SourceFile" &&
      Boolean(firstDirectChild(root, ["PackageClause", "FunctionDecl", "MethodDecl", "TypeDecl"])))
  ) {
    extractGo(root, doc, builder);
  } else if (
    ext === "rs" ||
    (rootName === "SourceFile" &&
      Boolean(firstDirectChild(root, ["StructItem", "EnumItem", "TraitItem", "ImplItem", "FunctionItem", "ModItem"])))
  ) {
    extractRust(root, doc, builder);
  } else if (
    ext === "py" ||
    ext === "pyi" ||
    (rootName === "Script" &&
      Boolean(firstDirectChild(root, ["ClassDefinition", "FunctionDefinition", "DecoratedStatement"])))
  ) {
    extractPython(root, doc, builder);
  } else if (
    ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].includes(ext) ||
    rootName === "Script"
  ) {
    extractJsTs(root, doc, builder);
  } else if (ext === "java") {
    extractJava(root, doc, builder);
  } else if (["c", "h", "cc", "cpp", "cxx", "hpp", "hh", "hxx", "mm"].includes(ext)) {
    extractCpp(root, doc, builder);
  } else if (ext === "php" || rootName === "Template") {
    extractPhp(root, doc, builder);
  } else if (["css", "scss", "less", "sass"].includes(ext) || rootName === "StyleSheet") {
    extractCss(root, doc, builder);
  } else if (["json", "jsonc"].includes(ext) || rootName === "JsonText") {
    extractJson(root, doc, builder);
  } else if (["yml", "yaml"].includes(ext) || rootName === "Stream") {
    extractYaml(root, doc, builder);
  } else if (["html", "htm", "xml", "svg", "vue", "svelte"].includes(ext) || rootName === "Document") {
    extractHtml(root, doc, builder);
  } else if (rootName === "Program") {
    // Disambiguate Java vs C/C++
    if (firstDirectChild(root, ["NamespaceDefinition", "FunctionDefinition", "PreprocInclude"])) {
      extractCpp(root, doc, builder);
    } else {
      extractJava(root, doc, builder);
    }
  }

  return builder.items;
}

// --- Lightweight Regex Fallback (for StreamLanguage / before async parser load) ---

interface FallbackRule {
  re: RegExp;
  kind: OutlineSymbolKind;
  level?: number;
  nameGroup?: number;
  detailGroup?: number;
}

function getFallbackRules(ext: string): FallbackRule[] {
  switch (ext) {
    case "go":
      return [
        { re: /^type\s+([A-Za-z_]\w*)\s+struct\b/, kind: "class", nameGroup: 1 },
        { re: /^type\s+([A-Za-z_]\w*)\s+interface\b/, kind: "interface", nameGroup: 1 },
        { re: /^type\s+([A-Za-z_]\w*)\b/, kind: "type", nameGroup: 1 },
        { re: /^func\s+\(\s*(?:\w+\s+)?(\*?[\w[\]]+)\s*\)\s*([A-Za-z_]\w*)\s*\(/, kind: "method", nameGroup: 2, detailGroup: 1 },
        { re: /^func\s+([A-Za-z_]\w*)\s*[([[]/, kind: "function", nameGroup: 1 },
      ];
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return [
        { re: /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class", nameGroup: 1 },
        { re: /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: "interface", nameGroup: 1 },
        { re: /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/, kind: "type", nameGroup: 1 },
        { re: /^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: "enum", nameGroup: 1 },
        { re: /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/, kind: "function", nameGroup: 1 },
        { re: /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, kind: "function", nameGroup: 1 },
        { re: /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:React\.)?(?:forwardRef|memo|lazy)\b/, kind: "function", nameGroup: 1 },
        { re: /^export\s+const\s+([A-Za-z_$][\w$]*)\b/, kind: "const", nameGroup: 1 },
      ];
    case "py":
    case "pyi":
      return [
        { re: /^class\s+([A-Za-z_]\w*)/, kind: "class", level: 1, nameGroup: 1 },
        { re: /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: "function", level: 1, nameGroup: 1 },
        { re: /^\s{2,}(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: "method", level: 2, nameGroup: 1 },
      ];
    case "rs":
      return [
        { re: /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/, kind: "class", nameGroup: 1 },
        { re: /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, kind: "enum", nameGroup: 1 },
        { re: /^(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/, kind: "interface", nameGroup: 1 },
        { re: /^impl(?:<[^>]*>)?\s+([^{]+?)\s*\{/, kind: "section", nameGroup: 1 },
        { re: /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function", level: 1, nameGroup: 1 },
        { re: /^\s{2,}(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: "method", level: 2, nameGroup: 1 },
      ];
    case "swift":
      return [
        { re: /^\s*(?:(?:public|private|internal|fileprivate|open|final)\s+)*(?:class|struct|actor)\s+([A-Za-z_]\w*)/, kind: "class", nameGroup: 1 },
        { re: /^\s*(?:(?:public|private|internal|fileprivate)\s+)*protocol\s+([A-Za-z_]\w*)/, kind: "interface", nameGroup: 1 },
        { re: /^\s*(?:(?:public|private|internal|fileprivate)\s+)*enum\s+([A-Za-z_]\w*)/, kind: "enum", nameGroup: 1 },
        { re: /^\s*extension\s+([A-Za-z_][\w.]*)/, kind: "section", nameGroup: 1 },
        { re: /^\s*(?:(?:public|private|internal|fileprivate|open|override|static|class|mutating)\s+)*func\s+([A-Za-z_]\w*)/, kind: "function", nameGroup: 1 },
      ];
    case "kt":
    case "kts":
    case "scala":
    case "dart":
      return [
        { re: /^\s*(?:(?:public|private|internal|protected|open|data|sealed|abstract|final)\s+)*(?:class|object)\s+([A-Za-z_]\w*)/, kind: "class", nameGroup: 1 },
        { re: /^\s*(?:(?:public|private|internal|sealed)\s+)*(?:interface|trait)\s+([A-Za-z_]\w*)/, kind: "interface", nameGroup: 1 },
        { re: /^\s*(?:(?:public|private|internal|protected|override|suspend|inline)\s+)*(?:fun|def)\s+(?:<[^>]+>\s+)?([A-Za-z_][\w.]*)\s*\(/, kind: "function", nameGroup: 1 },
      ];
    case "rb":
      return [
        { re: /^\s*module\s+([A-Za-z_][\w:]*)/, kind: "section", nameGroup: 1 },
        { re: /^\s*class\s+([A-Za-z_][\w:]*)/, kind: "class", nameGroup: 1 },
        { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/, kind: "function", nameGroup: 1 },
      ];
    case "sh":
    case "bash":
    case "zsh":
      return [
        { re: /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/, kind: "function", nameGroup: 1 },
        { re: /^function\s+([A-Za-z_][\w-]*)\s*\{/, kind: "function", nameGroup: 1 },
      ];
    case "toml":
    case "ini":
    case "cfg":
    case "conf":
      return [
        { re: /^\[\[([^\]]+)\]\]/, kind: "section", level: 2, nameGroup: 1 },
        { re: /^\[([^\]]+)\]/, kind: "section", level: 1, nameGroup: 1 },
      ];
    case "sql":
      return [
        { re: /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"[\w.]+)/i, kind: "class", nameGroup: 1 },
        { re: /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"[\w.]+)/i, kind: "function", nameGroup: 1 },
      ];
    case "makefile":
      return [
        { re: /^([A-Za-z0-9_.-]+)\s*:(?!=)/, kind: "section", nameGroup: 1 },
      ];
    case "dockerfile":
      return [
        { re: /^FROM\s+(.+)$/i, kind: "section", nameGroup: 1 },
      ];
    case "lua":
      return [
        { re: /^(?:local\s+)?function\s+([A-Za-z_][\w.:]*)\s*\(/, kind: "function", nameGroup: 1 },
      ];
    case "json":
    case "jsonc":
      return [
        { re: /^ {2}"([^"]+)"\s*:/, kind: "property", level: 1, nameGroup: 1 },
        { re: /^ {4}"([^"]+)"\s*:/, kind: "property", level: 2, nameGroup: 1 },
      ];
    case "yml":
    case "yaml":
      return [
        { re: /^([A-Za-z0-9_.-]+)\s*:/, kind: "property", level: 1, nameGroup: 1 },
        { re: /^ {2}([A-Za-z0-9_.-]+)\s*:/, kind: "property", level: 2, nameGroup: 1 },
      ];
    default:
      return [];
  }
}

export function extractCodeOutlineFallback(source: string, filePath: string): OutlineHeading[] {
  if (!source) return [];
  const lines = source.split("\n");
  if (isLikelyMinified(source.length, lines.length)) return [];

  const ext = getExt(filePath);
  const rules = getFallbackRules(ext);
  if (rules.length === 0) return [];

  const items: OutlineHeading[] = [];
  let inBlockComment = false;

  for (let i = 0; i < lines.length && items.length < MAX_OUTLINE_ITEMS; i++) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
      continue;
    }

    for (const rule of rules) {
      const m = rule.re.exec(rawLine);
      if (!m) continue;
      const name = (m[rule.nameGroup ?? 1] ?? "").trim();
      if (!name) continue;
      const detail = rule.detailGroup ? (m[rule.detailGroup] ?? "").trim() : undefined;
      const indent = rawLine.length - rawLine.trimStart().length;
      const level = rule.level ?? (indent >= 2 ? 2 : 1);
      const kind: OutlineSymbolKind =
        rule.kind === "function" && level > 1 ? "method" : rule.kind;
      items.push({
        id: `sym-${items.length}`,
        text: collapseWs(name),
        kind,
        level,
        lineNumber: i + 1,
        detail: detail ? collapseWs(detail, 32) : undefined,
      });
      break;
    }
  }

  return items;
}

export function extractCodeOutline(
  tree: Tree | null,
  doc: Text | null,
  source: string,
  filePath: string
): OutlineHeading[] {
  if (tree && doc) {
    const astItems = extractCodeOutlineFromTree(tree, doc, filePath);
    if (astItems.length > 0) return astItems;
  }
  return extractCodeOutlineFallback(source, filePath);
}

/**
 * Given the current cursor/scroll line number (1-based) and a sorted outline list,
 * returns the ID of the active symbol whose start line is <= activeLine.
 */
export function findActiveOutlineId(
  items: OutlineHeading[],
  activeLine: number
): string | null {
  if (items.length === 0 || activeLine <= 0) return null;
  let active: OutlineHeading | null = null;
  for (const item of items) {
    if (item.lineNumber <= activeLine) {
      active = item;
    } else {
      break;
    }
  }
  return active ? active.id : items[0]!.id;
}
