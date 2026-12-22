package workspace

import (
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

// MatchRange represents a half-open [Start, End) Unicode rune offset range of matched text.
type MatchRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// SearchHit represents a match from filename/path or content search.
type SearchHit struct {
	Path           string       `json:"path"`
	Name           string       `json:"name"`
	Line           int          `json:"line"`
	Snippet        string       `json:"snippet"`
	Score          int          `json:"score,omitempty"`
	MatchKind      string       `json:"matchKind,omitempty"` // "file" | "content" | ""
	NameMatches    []MatchRange `json:"nameMatches,omitempty"`
	PathMatches    []MatchRange `json:"pathMatches,omitempty"`
	SnippetMatches []MatchRange `json:"snippetMatches,omitempty"`
	// Source is "" for a file of the work tree, otherwise where the hit comes
	// from (ExternalDoc.Source, e.g. "notion"); SourceID identifies it there.
	// For such hits Path is the breadcrumb ("Parent/Child/Title"), not a file.
	Source   string `json:"source,omitempty"`
	SourceID string `json:"sourceId,omitempty"`
}

// ExternalDoc is a read-only document from outside the work tree (a mounted
// Notion page) searched together with the local files, with the same
// title/path fuzzy ranking, content matching, snippets and highlights.
type ExternalDoc struct {
	Source string
	ID     string
	// Name is the title; Dir the "/"-joined breadcrumb of its parents.
	Name string
	Dir  string
	// Load returns the locally cached text; ok is false when nothing is
	// cached, in which case only the title and breadcrumb are searched.
	Load func() (text string, ok bool)
}

type parsedQuery struct {
	raw        string
	tokens     []string
	targetLine int
}

// fileEntry is a search candidate: a file of the work tree, or (source set)
// an external document whose text comes from load.
type fileEntry struct {
	absPath    string
	rel        string
	name       string
	searchable bool
	entry      fs.DirEntry
	source     string
	sourceID   string
	load       func() (string, bool)
}

type scoredFileHit struct {
	hit     SearchHit
	relLen  int
	nameLen int
}

const (
	maxEmptyHits     = 50
	maxEmptyExternal = 15
	maxFileHits      = 40
	maxTotalHits     = 50
	maxContentScan   = 600
	maxContentSize   = 512 * 1024
	maxSnippetRunes  = 110
	searchNegInf     = -1 << 29
)

// SearchFiles searches files using VS Code-style free-order name+path fuzzy matching,
// followed by secondary content matches for searchable text documents.
func (m *Manager) SearchFiles(rootDir, query string) ([]SearchHit, error) {
	return m.SearchAll(rootDir, nil, query)
}

// SearchAll searches the files under rootDir ("" searches none) together with
// docs, ranked as one list: every candidate goes through the same name+path
// fuzzy tier and the same content tier.
func (m *Manager) SearchAll(rootDir string, docs []ExternalDoc, query string) ([]SearchHit, error) {
	var entries []fileEntry
	if rootDir != "" {
		local, err := walkSearchEntries(rootDir)
		if err != nil {
			return nil, err
		}
		entries = local
	}
	return searchEntries(entries, externalEntries(docs), parseSearchQuery(query)), nil
}

func walkSearchEntries(rootDir string) ([]fileEntry, error) {
	var entries []fileEntry
	err := filepath.WalkDir(rootDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if p != rootDir && (ignoredDirs[name] || strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(name, ".") {
			return nil
		}
		rel, relErr := filepath.Rel(rootDir, p)
		if relErr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		kind, _ := ClassifyFile(name)
		searchable := kind == "markdown" || kind == "code" || kind == "html" || kind == "table"
		entries = append(entries, fileEntry{
			absPath:    p,
			rel:        rel,
			name:       name,
			searchable: searchable,
			entry:      d,
		})
		return nil
	})
	return entries, err
}

var lineBreaks = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ")

func externalEntries(docs []ExternalDoc) []fileEntry {
	out := make([]fileEntry, 0, len(docs))
	for _, d := range docs {
		name := strings.TrimSpace(lineBreaks.Replace(d.Name))
		if d.Source == "" || name == "" {
			continue
		}
		rel := name
		if dir := strings.Trim(strings.TrimSpace(lineBreaks.Replace(d.Dir)), "/"); dir != "" {
			rel = dir + "/" + name
		}
		out = append(out, fileEntry{
			rel:        rel,
			name:       name,
			searchable: d.Load != nil,
			source:     d.Source,
			sourceID:   d.ID,
			load:       d.Load,
		})
	}
	return out
}

func (e fileEntry) hit() SearchHit {
	return SearchHit{Path: e.rel, Name: e.name, Source: e.source, SourceID: e.sourceID}
}

// readText returns the candidate's text for content search (size-capped).
func (e fileEntry) readText() (string, bool) {
	if e.load != nil {
		text, ok := e.load()
		if !ok || len(text) >= maxContentSize {
			return "", false
		}
		return text, true
	}
	if e.entry != nil {
		if info, err := e.entry.Info(); err != nil || info.Size() >= maxContentSize {
			return "", false
		}
	}
	data, err := os.ReadFile(e.absPath)
	if err != nil || len(data) >= maxContentSize {
		return "", false
	}
	return string(data), true
}

func lessScored(a, b scoredFileHit, byName bool) bool {
	if a.hit.Score != b.hit.Score {
		return a.hit.Score > b.hit.Score
	}
	if a.relLen != b.relLen {
		return a.relLen < b.relLen
	}
	if byName && a.nameLen != b.nameLen {
		return a.nameLen < b.nameLen
	}
	if a.hit.Path != b.hit.Path {
		return a.hit.Path < b.hit.Path
	}
	if a.hit.Source != b.hit.Source {
		return a.hit.Source < b.hit.Source
	}
	return a.hit.SourceID < b.hit.SourceID
}

func searchEntries(local, external []fileEntry, pq parsedQuery) []SearchHit {
	// Empty query: return a clean, deterministic list (root-level files first,
	// then path order), followed by external documents in the given order.
	if len(pq.tokens) == 0 {
		sort.Slice(local, func(i, j int) bool {
			di := strings.Count(local[i].rel, "/")
			dj := strings.Count(local[j].rel, "/")
			if di != dj {
				return di < dj
			}
			return strings.ToLower(local[i].rel) < strings.ToLower(local[j].rel)
		})
		localLimit := maxEmptyHits - min(len(external), maxEmptyExternal)
		if len(local) < localLimit {
			localLimit = len(local)
		}
		hits := make([]SearchHit, 0, maxEmptyHits)
		for _, e := range local[:localLimit] {
			hits = append(hits, e.hit())
		}
		for _, e := range external {
			if len(hits) >= maxEmptyHits {
				break
			}
			hits = append(hits, e.hit())
		}
		return hits
	}

	entries := make([]fileEntry, 0, len(local)+len(external))
	entries = append(entries, local...)
	entries = append(entries, external...)

	// Tier 1: VS Code-style free-combination name + path fuzzy search across all candidates.
	matched := make([]bool, len(entries))
	var fileHits []scoredFileHit

	for i, e := range entries {
		score, nameRanges, pathRanges, ok := matchFileTokens(e.rel, e.name, pq.tokens)
		if !ok {
			continue
		}
		matched[i] = true
		hit := e.hit()
		hit.Line = pq.targetLine
		hit.Score = score
		hit.MatchKind = "file"
		hit.NameMatches = nameRanges
		hit.PathMatches = pathRanges
		fileHits = append(fileHits, scoredFileHit{
			hit:     hit,
			relLen:  len([]rune(e.rel)),
			nameLen: len([]rune(e.name)),
		})
	}

	sort.Slice(fileHits, func(i, j int) bool { return lessScored(fileHits[i], fileHits[j], true) })

	if len(fileHits) > maxFileHits {
		fileHits = fileHits[:maxFileHits]
	}

	hits := make([]SearchHit, 0, len(fileHits)+16)
	for _, fh := range fileHits {
		hits = append(hits, fh.hit)
	}

	// If user explicitly specified file:line and we found file matches, return file matches directly.
	if pq.targetLine > 0 && len(hits) > 0 {
		return hits
	}

	// Tier 2: Content search (supports full query, multi-keyword lines, and hybrid path+content).
	maxContentHits := maxTotalHits - len(hits)
	if len(hits) > 0 && maxContentHits > 15 {
		maxContentHits = 15
	}
	if maxContentHits <= 0 {
		return hits
	}

	// Each source (the work tree, Notion, …) has its own scan budget so a
	// large repository never starves the others, and the reverse.
	var contentHits []scoredFileHit
	scanned := map[string]int{}
	found := map[string]int{}
	for i, e := range entries {
		if !e.searchable || matched[i] {
			continue
		}
		if scanned[e.source] >= maxContentScan || found[e.source] >= maxContentHits*2 {
			continue
		}
		text, ok := e.readText()
		if !ok {
			continue
		}
		scanned[e.source]++

		if hit, ok := matchFileContent(e, text, pq.raw, pq.tokens); ok {
			found[e.source]++
			contentHits = append(contentHits, scoredFileHit{
				hit:     hit,
				relLen:  len([]rune(e.rel)),
				nameLen: len([]rune(e.name)),
			})
		}
	}

	sort.Slice(contentHits, func(i, j int) bool { return lessScored(contentHits[i], contentHits[j], false) })

	if len(contentHits) > maxContentHits {
		contentHits = contentHits[:maxContentHits]
	}
	for _, ch := range contentHits {
		hits = append(hits, ch.hit)
	}

	return hits
}

// parseSearchQuery splits whitespace-delimited tokens, normalizes backslashes to slashes,
// and optionally extracts a trailing VS Code-style :line (or :line:col) jump suffix.
func parseSearchQuery(query string) parsedQuery {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		return parsedQuery{}
	}

	fields := strings.Fields(trimmed)
	targetLine := 0

	if len(fields) > 0 {
		last := fields[len(fields)-1]
		if prefix, line, ok := splitTrailingLineSuffix(last); ok {
			if prefix != "" {
				fields[len(fields)-1] = prefix
				targetLine = line
			} else if len(fields) > 1 {
				fields = fields[:len(fields)-1]
				targetLine = line
			}
		}
	}

	tokens := make([]string, 0, len(fields))
	for _, f := range fields {
		norm := strings.ReplaceAll(f, "\\", "/")
		if norm != "" {
			tokens = append(tokens, norm)
		}
	}

	return parsedQuery{
		raw:        trimmed,
		tokens:     tokens,
		targetLine: targetLine,
	}
}

// splitTrailingLineSuffix parses "foo.ts:12", "foo.ts:12:4", or ":12".
func splitTrailingLineSuffix(token string) (prefix string, line int, ok bool) {
	idx := strings.LastIndex(token, ":")
	if idx < 0 {
		return "", 0, false
	}
	tail := token[idx+1:]
	if tail == "" {
		return "", 0, false
	}
	n, err := strconv.Atoi(tail)
	if err != nil || n <= 0 {
		return "", 0, false
	}
	head := token[:idx]
	// Support :line:col format (e.g. file.ts:42:8 -> line 42)
	if idx2 := strings.LastIndex(head, ":"); idx2 >= 0 {
		mid := head[idx2+1:]
		if mid != "" {
			if lineNum, err2 := strconv.Atoi(mid); err2 == nil && lineNum > 0 {
				return head[:idx2], lineNum, true
			}
		}
	}
	return head, n, true
}

func toLowerRunes(s string) ([]rune, []rune) {
	orig := []rune(s)
	low := make([]rune, len(orig))
	for i, r := range orig {
		low[i] = unicode.ToLower(r)
	}
	return orig, low
}

func isWordSeparator(r rune) bool {
	switch r {
	case '-', '_', '.', ' ', '(', ')', '[', ']', '{', '}', '@', '#':
		return true
	default:
		return false
	}
}

func runeScriptClass(r rune) int {
	switch {
	case unicode.IsDigit(r):
		return 1
	case r < 128 && unicode.IsLetter(r):
		return 2
	case unicode.Is(unicode.Han, r):
		return 3
	case unicode.IsLetter(r):
		return 4
	default:
		return 0
	}
}

func computeBoundaryBonuses(orig []rune, nameStart int) []int {
	n := len(orig)
	bonus := make([]int, n)
	for j := 0; j < n; j++ {
		switch {
		case j == nameStart:
			bonus[j] = 26
		case j == 0:
			bonus[j] = 20
		case orig[j-1] == '/':
			bonus[j] = 20
		case isWordSeparator(orig[j-1]):
			bonus[j] = 16
		case unicode.IsLower(orig[j-1]) && unicode.IsUpper(orig[j]):
			bonus[j] = 14
		default:
			cPrev := runeScriptClass(orig[j-1])
			cCurr := runeScriptClass(orig[j])
			if cPrev != 0 && cCurr != 0 && cPrev != cCurr {
				bonus[j] = 10
			}
		}
	}
	return bonus
}

func isSubsequence(pattern, target []rune) bool {
	m, n := len(pattern), len(target)
	if m == 0 || m > n {
		return false
	}
	pi := 0
	for ti := 0; ti < n && pi < m; ti++ {
		if target[ti] == pattern[pi] {
			pi++
		}
	}
	return pi == m
}

// fuzzyMatchDP computes the optimal VS Code-style fuzzy subsequence match score and matched rune indices.
func fuzzyMatchDP(
	pOrig, pLow []rune,
	tOrig, tLow []rune,
	boundary []int,
	nameStart int,
	startOffset int,
	endOffset int,
) (int, []int, bool) {
	subOrig := tOrig[startOffset:endOffset]
	subLow := tLow[startOffset:endOffset]
	subBoundary := boundary[startOffset:endOffset]

	m, n := len(pLow), len(subLow)
	if !isSubsequence(pLow, subLow) {
		return 0, nil, false
	}

	matchScore := make([]int, m*n)
	bestScore := make([]int, m*n)
	bestPos := make([]int, m*n)
	parent := make([]int, m*n)

	for k := range matchScore {
		matchScore[k] = searchNegInf
		bestScore[k] = searchNegInf
		bestPos[k] = -1
		parent[k] = -1
	}

	for i := 0; i < m; i++ {
		row := i * n
		prevRow := (i - 1) * n
		for j := i; j < n; j++ {
			if pLow[i] == subLow[j] {
				absJ := startOffset + j
				charScore := 4 + subBoundary[j]
				if pOrig[i] == subOrig[j] {
					if unicode.IsUpper(pOrig[i]) {
						charScore += 2
					} else {
						charScore += 1
					}
				}
				if absJ >= nameStart {
					charScore += 8
				}

				if i == 0 {
					matchScore[row+j] = charScore
					parent[row+j] = -1
				} else {
					bestPrev := searchNegInf
					bestPrevJ := -1

					// Consecutive transition from (i-1, j-1)
					if j > 0 && matchScore[prevRow+j-1] > searchNegInf {
						cand := matchScore[prevRow+j-1] + charScore + 18
						if cand > bestPrev {
							bestPrev = cand
							bestPrevJ = j - 1
						}
					}

					// Non-consecutive transition from best position k <= j-2
					if j >= 2 && bestScore[prevRow+j-2] > searchNegInf {
						cand := bestScore[prevRow+j-2] + charScore - 4
						if cand > bestPrev {
							bestPrev = cand
							bestPrevJ = bestPos[prevRow+j-2]
						}
					}

					matchScore[row+j] = bestPrev
					parent[row+j] = bestPrevJ
				}
			}

			// Update prefix-best for row i
			curBest := matchScore[row+j]
			curPos := j
			if j > 0 && bestScore[row+j-1] >= curBest {
				curBest = bestScore[row+j-1]
				curPos = bestPos[row+j-1]
			}
			bestScore[row+j] = curBest
			bestPos[row+j] = curPos
		}
	}

	lastRow := (m - 1) * n
	finalScore := bestScore[lastRow+n-1]
	endJ := bestPos[lastRow+n-1]
	if finalScore <= searchNegInf/2 || endJ < 0 {
		return 0, nil, false
	}

	positions := make([]int, m)
	curJ := endJ
	for i := m - 1; i >= 0; i-- {
		positions[i] = startOffset + curJ
		curJ = parent[i*n+curJ]
	}
	return finalScore, positions, true
}

func isContiguous(pos []int) bool {
	for i := 1; i < len(pos); i++ {
		if pos[i] != pos[i-1]+1 {
			return false
		}
	}
	return len(pos) > 0
}

func runesEqual(a, b []rune) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func stemSlice(nameLow []rune) []rune {
	for i := len(nameLow) - 1; i > 0; i-- {
		if nameLow[i] == '.' {
			return nameLow[:i]
		}
	}
	return nameLow
}

func applyTokenBonuses(baseScore int, pLow, relLow []rune, boundary []int, nameStart int, pos []int) int {
	score := baseScore
	first := pos[0]
	last := pos[len(pos)-1]
	contig := isContiguous(pos)
	allInName := first >= nameStart
	allInDir := last < nameStart
	nameLow := relLow[nameStart:]

	if allInName {
		score += 15
		if runesEqual(pLow, nameLow) {
			score += 80
		} else if runesEqual(pLow, stemSlice(nameLow)) {
			score += 65
		} else if contig && first == nameStart {
			score += 40
		} else if contig {
			if boundary[first] > 0 {
				score += 25
			} else {
				score += 10
			}
		} else if len(pos) >= 2 && first == nameStart {
			allBoundary := true
			for _, p := range pos {
				if boundary[p] < 14 {
					allBoundary = false
					break
				}
			}
			if allBoundary {
				score += 24
			}
		}
	} else if allInDir && contig {
		startsSeg := first == 0 || relLow[first-1] == '/'
		endsSeg := last+1 < len(relLow) && relLow[last+1] == '/'
		if startsSeg && endsSeg {
			score += 25
		} else if startsSeg {
			score += 15
		}
	} else if contig && first == 0 && last == len(relLow)-1 {
		score += 80
	}

	// Mild compactness tie-breaker (scaled & capped so boundary acronyms and cross-dir matches stay strong)
	spanWaste := ((last - first + 1) - len(pos)) / 3
	if spanWaste > 12 {
		spanWaste = 12
	}
	score -= spanWaste

	return score
}

// matchFileTokens checks whether EVERY token matches the file's name or path (in any order)
// and returns the combined relevance score and merged highlight ranges.
func matchFileTokens(rel, name string, tokens []string) (int, []MatchRange, []MatchRange, bool) {
	relOrig, relLow := toLowerRunes(rel)
	nameRunes := []rune(name)
	nameStart := len(relOrig) - len(nameRunes)
	if nameStart < 0 {
		nameStart = 0
	}
	boundary := computeBoundaryBonuses(relOrig, nameStart)

	matchedMask := make([]bool, len(relOrig))
	totalScore := 0
	hasDirHit := false
	hasNameHit := false

	for _, tok := range tokens {
		pOrig, pLow := toLowerRunes(tok)
		containsSlash := strings.ContainsRune(tok, '/')

		bestScore := searchNegInf
		var bestPositions []int

		// 1. If token has no '/', evaluate matching strictly inside the filename first.
		if !containsSlash && len(nameRunes) > 0 {
			if s, pos, ok := fuzzyMatchDP(pOrig, pLow, relOrig, relLow, boundary, nameStart, nameStart, len(relOrig)); ok {
				s = applyTokenBonuses(s, pLow, relLow, boundary, nameStart, pos)
				bestScore = s
				bestPositions = pos
			}
		}

		// 2. Also evaluate matching across the full relative path (handles dir tokens and cross-segment fuzzy).
		if s, pos, ok := fuzzyMatchDP(pOrig, pLow, relOrig, relLow, boundary, nameStart, 0, len(relOrig)); ok {
			s = applyTokenBonuses(s, pLow, relLow, boundary, nameStart, pos)
			if s > bestScore {
				bestScore = s
				bestPositions = pos
			}
		}

		if bestPositions == nil {
			return 0, nil, nil, false
		}

		totalScore += bestScore
		for _, p := range bestPositions {
			matchedMask[p] = true
			if p < nameStart {
				if relOrig[p] != '/' {
					hasDirHit = true
				}
			} else {
				hasNameHit = true
			}
		}
	}

	// Free-combination bonus when query tokens cover both directory path and filename.
	if len(tokens) > 1 && hasDirHit && hasNameHit {
		totalScore += 24
	}

	// Mild reward for distinct matched characters (helps differentiate multi-occurrence paths).
	distinctCount := 0
	for _, m := range matchedMask {
		if m {
			distinctCount++
		}
	}
	totalScore += distinctCount * 2

	pathRanges := maskToRanges(matchedMask, 0)
	nameRanges := maskToRanges(matchedMask[nameStart:], 0)
	return totalScore, nameRanges, pathRanges, true
}

func maskToRanges(mask []bool, offset int) []MatchRange {
	var ranges []MatchRange
	inRange := false
	start := 0
	for i, ok := range mask {
		if ok && !inRange {
			start = i + offset
			inRange = true
		} else if !ok && inRange {
			ranges = append(ranges, MatchRange{Start: start, End: i + offset})
			inRange = false
		}
	}
	if inRange {
		ranges = append(ranges, MatchRange{Start: start, End: len(mask) + offset})
	}
	return ranges
}

// matchFileContent searches a candidate's text lines for the query or hybrid (path + content) tokens.
func matchFileContent(e fileEntry, text, rawQuery string, tokens []string) (SearchHit, bool) {
	relOrig, relLow := toLowerRunes(e.rel)
	relLowerStr := string(relLow)
	nameLen := len([]rune(e.name))
	nameStart := len(relOrig) - nameLen
	if nameStart < 0 {
		nameStart = 0
	}

	// Identify tokens that are substrings of the path when multi-token (enables "规划 富文本").
	var pathTokens []string
	var contentTokens []string
	if len(tokens) > 1 {
		for _, tok := range tokens {
			_, tokLow := toLowerRunes(tok)
			if strings.Contains(relLowerStr, string(tokLow)) {
				pathTokens = append(pathTokens, tok)
			} else {
				contentTokens = append(contentTokens, tok)
			}
		}
	}
	if len(contentTokens) == 0 {
		contentTokens = tokens
		pathTokens = nil
	}

	rawLower := strings.ToLower(rawQuery)
	contentLowerTokens := make([]string, len(contentTokens))
	for i, tok := range contentTokens {
		_, tokLow := toLowerRunes(tok)
		contentLowerTokens[i] = string(tokLow)
	}

	lines := strings.Split(text, "\n")
	for idx, rawLine := range lines {
		lineLow := strings.ToLower(rawLine)
		matchedAll := true
		for _, ct := range contentLowerTokens {
			if !strings.Contains(lineLow, ct) {
				matchedAll = false
				break
			}
		}
		if !matchedAll {
			continue
		}

		snippet, snippetMatches := buildContentSnippet(rawLine, contentLowerTokens)

		score := 10
		if strings.Contains(lineLow, rawLower) {
			score += 15
		}
		if len(pathTokens) > 0 {
			score += 20 * len(pathTokens)
		}

		var nameRanges, pathRanges []MatchRange
		if len(pathTokens) > 0 {
			_, nameRanges, pathRanges, _ = matchFileTokens(e.rel, e.name, pathTokens)
		}

		hit := e.hit()
		hit.Line = idx + 1
		hit.Snippet = snippet
		hit.Score = score
		hit.MatchKind = "content"
		hit.NameMatches = nameRanges
		hit.PathMatches = pathRanges
		hit.SnippetMatches = snippetMatches
		return hit, true
	}

	return SearchHit{}, false
}

// buildContentSnippet trims and crops a matched line by Unicode runes around the first match
// and returns the rune match ranges inside the resulting snippet.
func buildContentSnippet(rawLine string, lowerTokens []string) (string, []MatchRange) {
	trimmed := strings.TrimSpace(rawLine)
	orig, low := toLowerRunes(trimmed)
	n := len(orig)
	if n == 0 {
		return "", nil
	}

	// Find earliest match position in runes
	firstMatch := n
	for _, tok := range lowerTokens {
		tokRunes := []rune(tok)
		if idx := indexRunes(low, tokRunes); idx >= 0 && idx < firstMatch {
			firstMatch = idx
		}
	}
	if firstMatch == n {
		firstMatch = 0
	}

	start := 0
	end := n
	prefixEllipsis := false
	suffixEllipsis := false

	if n > maxSnippetRunes {
		if firstMatch > 32 {
			start = firstMatch - 28
			prefixEllipsis = true
		}
		end = start + maxSnippetRunes
		if end > n {
			end = n
			if end-maxSnippetRunes > 0 {
				start = end - maxSnippetRunes
				prefixEllipsis = start > 0
			}
		} else if end < n {
			suffixEllipsis = true
		}
	}

	var outRunes []rune
	if prefixEllipsis {
		outRunes = append(outRunes, '…')
	}
	outRunes = append(outRunes, orig[start:end]...)
	if suffixEllipsis {
		outRunes = append(outRunes, '…')
	}

	outStr := string(outRunes)
	_, outLow := toLowerRunes(outStr)
	mask := make([]bool, len(outLow))
	for _, tok := range lowerTokens {
		tokRunes := []rune(tok)
		if len(tokRunes) == 0 {
			continue
		}
		searchFrom := 0
		for searchFrom <= len(outLow)-len(tokRunes) {
			relIdx := indexRunes(outLow[searchFrom:], tokRunes)
			if relIdx < 0 {
				break
			}
			absIdx := searchFrom + relIdx
			for k := 0; k < len(tokRunes); k++ {
				mask[absIdx+k] = true
			}
			searchFrom = absIdx + len(tokRunes)
		}
	}

	return outStr, maskToRanges(mask, 0)
}

func indexRunes(haystack, needle []rune) int {
	m := len(needle)
	if m == 0 || m > len(haystack) {
		return -1
	}
	limit := len(haystack) - m
	for i := 0; i <= limit; i++ {
		if haystack[i] != needle[0] {
			continue
		}
		ok := true
		for j := 1; j < m; j++ {
			if haystack[i+j] != needle[j] {
				ok = false
				break
			}
		}
		if ok {
			return i
		}
	}
	return -1
}
