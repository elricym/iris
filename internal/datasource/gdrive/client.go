package gdrive

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"iris/internal/datasource"
)

// DefaultAPIBaseURL is the Google Drive REST API v3 root.
const DefaultAPIBaseURL = "https://www.googleapis.com"

const (
	fileMetaFields = "id,name,mimeType,webViewLink,parents,size,modifiedTime,md5Checksum,trashed,shortcutDetails(targetId,targetMimeType)"
	fileListFields = "nextPageToken,files(" + fileMetaFields + ")"
	changeFields   = "nextPageToken,newStartPageToken,changes(fileId,removed,file(" + fileMetaFields + "))"
)

// apiClient talks directly to Google Drive REST API v3 using pure Go stdlib
// net/http and the shared Retry-After-aware datasource.Limiter.
type apiClient struct {
	baseURL string
	hc      *http.Client
	limiter *datasource.Limiter
	token   func(ctx context.Context, forceRefresh bool) (string, error)
}

type aboutResponse struct {
	User struct {
		DisplayName  string `json:"displayName"`
		EmailAddress string `json:"emailAddress"`
		PermissionID string `json:"permissionId"`
	} `json:"user"`
}

type driveFile struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	MimeType        string   `json:"mimeType"`
	WebViewLink     string   `json:"webViewLink"`
	Parents         []string `json:"parents"`
	Size            string   `json:"size"`
	ModifiedTime    string   `json:"modifiedTime"`
	MD5Checksum     string   `json:"md5Checksum"`
	Trashed         bool     `json:"trashed"`
	ShortcutDetails *struct {
		TargetID       string `json:"targetId"`
		TargetMimeType string `json:"targetMimeType"`
	} `json:"shortcutDetails"`
}

func (f driveFile) sizeBytes() int64 {
	if f.Size == "" {
		return 0
	}
	n, _ := strconv.ParseInt(f.Size, 10, 64)
	return n
}

func (f driveFile) editedAt() time.Time {
	if f.ModifiedTime == "" {
		return time.Time{}
	}
	t, _ := time.Parse(time.RFC3339, f.ModifiedTime)
	return t.UTC()
}

type fileListResponse struct {
	NextPageToken string      `json:"nextPageToken"`
	Files         []driveFile `json:"files"`
}

type sharedDrive struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type driveListResponse struct {
	NextPageToken string        `json:"nextPageToken"`
	Drives        []sharedDrive `json:"drives"`
}

type startPageTokenResponse struct {
	StartPageToken string `json:"startPageToken"`
}

type changeEntry struct {
	FileID  string     `json:"fileId"`
	Removed bool       `json:"removed"`
	File    *driveFile `json:"file"`
}

type changeListResponse struct {
	NextPageToken     string        `json:"nextPageToken"`
	NewStartPageToken string        `json:"newStartPageToken"`
	Changes           []changeEntry `json:"changes"`
}

type googleErrorBody struct {
	Error struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Errors  []struct {
			Reason string `json:"reason"`
		} `json:"errors"`
	} `json:"error"`
}

func (c *apiClient) do(ctx context.Context, method, path string, q url.Values, maxBody int64) ([]byte, int, error) {
	u := strings.TrimRight(c.baseURL, "/") + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}

	var (
		refreshed bool
		outBody   []byte
		outStatus int
	)

	exec := func(ctx context.Context) error {
		tok, err := c.token(ctx, refreshed)
		if err != nil {
			return err
		}
		req, err := http.NewRequestWithContext(ctx, method, u, nil)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Accept", "application/json")

		resp, err := c.hc.Do(req)
		if err != nil {
			return err
		}
		limit := maxBody
		if limit <= 0 {
			limit = 8 << 20
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		resp.Body.Close()
		outStatus = resp.StatusCode
		if readErr != nil {
			return readErr
		}

		// Retry once on 401 after forcing a token refresh.
		if resp.StatusCode == http.StatusUnauthorized && !refreshed {
			refreshed = true
			return &datasource.RetryableError{Err: ErrReauth}
		}

		// Handle rate limits (429 or 403 rateLimitExceeded / userRateLimitExceeded).
		if resp.StatusCode == http.StatusTooManyRequests || isRateLimit403(resp.StatusCode, body) {
			return &datasource.RetryableError{
				RateLimited: true,
				RetryAfter:  datasource.ParseRetryAfter(resp.Header.Get("Retry-After"), time.Now()),
				Err:         ErrRateLimited,
			}
		}

		if resp.StatusCode >= 500 && resp.StatusCode < 600 {
			return &datasource.RetryableError{
				RetryAfter: datasource.ParseRetryAfter(resp.Header.Get("Retry-After"), time.Now()),
				Err:        classifyAPIError(resp.StatusCode, body),
			}
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return classifyAPIError(resp.StatusCode, body)
		}
		outBody = body
		return nil
	}

	var err error
	if c.limiter != nil {
		err = c.limiter.Do(ctx, exec)
		if errors.Is(err, datasource.ErrRateLimited) {
			err = ErrRateLimited
		}
	} else {
		err = exec(ctx)
		var re *datasource.RetryableError
		if errors.As(err, &re) && refreshed {
			err = exec(ctx)
		}
	}
	if err != nil {
		return nil, outStatus, err
	}
	return outBody, outStatus, nil
}

func isRateLimit403(status int, body []byte) bool {
	if status != http.StatusForbidden {
		return false
	}
	var ge googleErrorBody
	if json.Unmarshal(body, &ge) != nil {
		return false
	}
	for _, e := range ge.Error.Errors {
		switch e.Reason {
		case "rateLimitExceeded", "userRateLimitExceeded", "sharingRateLimitExceeded":
			return true
		}
	}
	return false
}

func classifyAPIError(status int, body []byte) error {
	var ge googleErrorBody
	_ = json.Unmarshal(body, &ge)
	reason := ""
	if len(ge.Error.Errors) > 0 {
		reason = ge.Error.Errors[0].Reason
	}
	switch {
	case status == http.StatusUnauthorized:
		return ErrReauth
	case status == http.StatusNotFound:
		return ErrInaccessible
	case status == http.StatusGone:
		return ErrChangeTokenExpired
	case status == http.StatusForbidden:
		switch reason {
		case "exportSizeLimitExceeded":
			return ErrExportTooLarge
		case "insufficientFilePermissions", "notFound", "cannotDownloadFile", "fileNotDownloadable":
			return ErrInaccessible
		case "appNotAuthorizedToFile":
			return ErrInaccessible
		case "insufficientPermissions":
			return ErrReauth
		}
		if strings.Contains(strings.ToLower(ge.Error.Message), "too large to be exported") {
			return ErrExportTooLarge
		}
		return ErrInaccessible
	case status == http.StatusBadRequest && strings.Contains(strings.ToLower(ge.Error.Message), "startpagetoken"):
		return ErrChangeTokenExpired
	default:
		if ge.Error.Message != "" {
			return fmt.Errorf("%w: HTTP %d: %s", ErrUnexpected, status, ge.Error.Message)
		}
		return fmt.Errorf("%w: HTTP %d", ErrUnexpected, status)
	}
}

func (c *apiClient) About(ctx context.Context) (aboutResponse, error) {
	q := url.Values{"fields": {"user(displayName,emailAddress,permissionId)"}}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/about", q, 1<<20)
	if err != nil {
		return aboutResponse{}, err
	}
	var out aboutResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return aboutResponse{}, fmt.Errorf("%w: %v", ErrUnexpected, err)
	}
	return out, nil
}

func (c *apiClient) GetFileMeta(ctx context.Context, fileID string) (driveFile, error) {
	q := url.Values{
		"supportsAllDrives": {"true"},
		"fields":            {fileMetaFields},
	}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/files/"+url.PathEscape(fileID), q, 1<<20)
	if err != nil {
		return driveFile{}, err
	}
	var f driveFile
	if err := json.Unmarshal(body, &f); err != nil {
		return driveFile{}, fmt.Errorf("%w: %v", ErrUnexpected, err)
	}
	if f.Trashed {
		return f, ErrInaccessible
	}
	return f, nil
}

// ResolveShortcut follows a shortcut one hop (guarded against loops).
func (c *apiClient) ResolveShortcut(ctx context.Context, f driveFile) (resolved driveFile, isShortcut bool, targetID string, err error) {
	if f.MimeType != MimeShortcut || f.ShortcutDetails == nil || f.ShortcutDetails.TargetID == "" {
		return f, false, "", nil
	}
	tid := f.ShortcutDetails.TargetID
	if tid == f.ID {
		return f, true, tid, ErrInaccessible
	}
	target, err := c.GetFileMeta(ctx, tid)
	if err != nil {
		return f, true, tid, err
	}
	// Do not chain infinitely on nested shortcuts.
	if target.MimeType == MimeShortcut {
		return target, true, tid, ErrInaccessible
	}
	if target.Name == "" {
		target.Name = f.Name
	}
	return target, true, tid, nil
}

func (c *apiClient) ListFiles(ctx context.Context, query string, pageSize int, pageToken string, orderBy string) (fileListResponse, error) {
	if pageSize <= 0 || pageSize > 100 {
		pageSize = 50
	}
	q := url.Values{
		"supportsAllDrives":         {"true"},
		"includeItemsFromAllDrives": {"true"},
		"fields":                    {fileListFields},
		"pageSize":                  {strconv.Itoa(pageSize)},
	}
	if query != "" {
		q.Set("q", query)
	}
	if pageToken != "" {
		q.Set("pageToken", pageToken)
	}
	if orderBy != "" {
		q.Set("orderBy", orderBy)
	}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/files", q, 4<<20)
	if err != nil {
		return fileListResponse{}, err
	}
	var out fileListResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return fileListResponse{}, fmt.Errorf("%w: %v", ErrUnexpected, err)
	}
	return out, nil
}

func (c *apiClient) ListSharedDrives(ctx context.Context) ([]sharedDrive, error) {
	q := url.Values{"pageSize": {"50"}, "fields": {"nextPageToken,drives(id,name)"}}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/drives", q, 2<<20)
	if err != nil {
		return nil, err
	}
	var out driveListResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUnexpected, err)
	}
	return out.Drives, nil
}

func (c *apiClient) ExportFile(ctx context.Context, fileID, mimeType string, maxBytes int64) ([]byte, bool, error) {
	q := url.Values{"mimeType": {mimeType}}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/files/"+url.PathEscape(fileID)+"/export", q, maxBytes)
	if err != nil {
		return nil, false, err
	}
	truncated := false
	if maxBytes > 0 && int64(len(body)) > maxBytes {
		body = body[:maxBytes]
		truncated = true
	}
	return body, truncated, nil
}

func (c *apiClient) DownloadFile(ctx context.Context, fileID string, maxBytes int64) ([]byte, bool, error) {
	q := url.Values{
		"alt":               {"media"},
		"supportsAllDrives": {"true"},
	}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/files/"+url.PathEscape(fileID), q, maxBytes)
	if err != nil {
		return nil, false, err
	}
	truncated := false
	if maxBytes > 0 && int64(len(body)) > maxBytes {
		body = body[:maxBytes]
		truncated = true
	}
	return body, truncated, nil
}

func (c *apiClient) GetStartPageToken(ctx context.Context) (string, error) {
	q := url.Values{"supportsAllDrives": {"true"}}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/changes/startPageToken", q, 1<<20)
	if err != nil {
		return "", err
	}
	var out startPageTokenResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return "", fmt.Errorf("%w: %v", ErrUnexpected, err)
	}
	if out.StartPageToken == "" {
		return "", errors.New("gdrive: empty startPageToken")
	}
	return out.StartPageToken, nil
}

func (c *apiClient) ListChanges(ctx context.Context, pageToken string) (changeListResponse, error) {
	q := url.Values{
		"pageToken":                 {pageToken},
		"supportsAllDrives":         {"true"},
		"includeItemsFromAllDrives": {"true"},
		"includeRemoved":            {"true"},
		"pageSize":                  {"200"},
		"fields":                    {changeFields},
	}
	body, _, err := c.do(ctx, http.MethodGet, "/drive/v3/changes", q, 4<<20)
	if err != nil {
		return changeListResponse{}, err
	}
	var out changeListResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return changeListResponse{}, fmt.Errorf("%w: %v", ErrUnexpected, err)
	}
	return out, nil
}

func escapeDriveQuery(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `'`, `\'`)
	return s
}
