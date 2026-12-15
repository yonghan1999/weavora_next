// Package driver pins the unmodified Wintun 0.14.1 x64 distribution.
package driver

import (
	"crypto/sha256"
	"encoding/hex"
)

const (
	DLL     = "e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce"
	License = "183adac21e7d96c508c8fd34d394b7b6708bc81564ad1bad61ab66143a008cd2"
)

func Matches(data []byte, digest string) bool {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:]) == digest
}
