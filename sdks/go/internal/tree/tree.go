// Package tree is which files under a folder an artifact made from it holds, so publishing a folder and syncing one
// never disagree on them.
package tree

import (
	"io/fs"
	"path/filepath"
	"strings"
)

// Walk calls visit with each regular file under dir, by its path and its slash-separated path relative to dir. Dot
// files and dot directories (.git, .DS_Store) and links are left out.
func Walk(dir string, visit func(path, rel string, entry fs.DirEntry) error) error {
	return filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path != dir && strings.HasPrefix(entry.Name(), ".") {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		return visit(path, filepath.ToSlash(rel), entry)
	})
}
