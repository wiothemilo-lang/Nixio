package architecture

import (
	"fmt"
	"path/filepath"
)

type Contract struct {
	Package   string `json:"package"`
	Symbol    string `json:"symbol"`
	Signature string `json:"signature"`
}

func LoadContracts(root string) ([]Contract, error) {
	var contracts []Contract
	err := loadJSON(filepath.Join(root, ContractsPath), &contracts)
	return contracts, err
}

func Signature(sources []Source, pkg, symbol string) (string, error) {
	var signature string
	for _, s := range sources {
		if s.Test || s.Package != pkg {
			continue
		}
		if value, ok := s.API[symbol]; ok {
			if signature != "" && value != signature {
				return "", fmt.Errorf("%s: ambiguous contract signature for %s.%s", s.Path, pkg, symbol)
			}
			signature = value
		}
	}
	if signature == "" {
		return "", fmt.Errorf("missing boundary API %s.%s; document migration", pkg, symbol)
	}
	return signature, nil
}

func CheckContracts(p Policy, sources []Source, contracts []Contract) error {
	var problems []string
	seen := map[[2]string]bool{}
	if len(contracts) == 0 {
		problems = append(problems, "boundary API inventory is empty")
	}
	for _, c := range contracts {
		key := [2]string{c.Package, c.Symbol}
		if _, ok := p.Owner(c.Package); !ok {
			problems = append(problems, "unmapped boundary API "+c.Package+"."+c.Symbol)
		}
		if seen[key] {
			problems = append(problems, "duplicate boundary API "+c.Package+"."+c.Symbol)
		}
		seen[key] = true
		actual, err := Signature(sources, c.Package, c.Symbol)
		if err != nil {
			problems = append(problems, err.Error())
		} else if actual != c.Signature {
			problems = append(problems, fmt.Sprintf("boundary API changed: %s.%s\n  was: %s\n  now: %s\n  review the compatibility ledger and migration before updating the contract", c.Package, c.Symbol, c.Signature, actual))
		}
	}
	return diagnostics(problems)
}
