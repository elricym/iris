package main

import "errors"

var errPluginDisabled = errors.New("plugin disabled")

type pluginState struct {
	notion    bool
	gdrive    bool
	providers map[string]bool
}

func (s *AppService) enabledPlugins() pluginState {
	if p := s.plugins.Load(); p != nil {
		return *p
	}
	return pluginState{}
}

func (s *AppService) sourcePluginEnabled(provider string) bool {
	p := s.enabledPlugins()
	switch provider {
	case "notion":
		return p.notion
	case "gdrive":
		return p.gdrive
	default:
		return false
	}
}

// ConfigurePlugins applies a complete snapshot. Until preferences arrive, no
// provider can be invoked and no background source sync starts.
func (s *AppService) ConfigurePlugins(notionEnabled bool, gdriveEnabled bool, providers []string) {
	p := &pluginState{notion: notionEnabled, gdrive: gdriveEnabled, providers: make(map[string]bool)}
	for _, name := range providers {
		switch name {
		case "agy", "claude", "codex", "gemini":
			p.providers[name] = true
		}
	}
	s.pluginMu.Lock()
	defer s.pluginMu.Unlock()
	old := s.plugins.Swap(p)
	if s.notion != nil && (old == nil || old.notion != notionEnabled) {
		if notionEnabled {
			s.notion.Start()
		} else {
			s.notion.Pause()
		}
	}
	if s.gdrive != nil && (old == nil || old.gdrive != gdriveEnabled) {
		if gdriveEnabled {
			s.gdrive.Start()
		} else {
			s.gdrive.Pause()
		}
	}
}
