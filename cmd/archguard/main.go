// Command archguard checks repo source boundaries and reports change impact.
package main

import (
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/architecture"
)

func run(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: archguard check|graph|impact|signature [flags]")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	root := flags.String("root", ".", "repository root")
	base := flags.String("base", "origin/main", "base ref for impact")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	sources, err := architecture.ReadGraph(*root)
	if err != nil {
		return err
	}
	if args[0] == "signature" {
		if flags.NArg() != 2 {
			return fmt.Errorf("signature requires package directory and symbol")
		}
		signature, err := architecture.Signature(sources, flags.Arg(0), flags.Arg(1))
		if err != nil {
			return err
		}
		fmt.Println(signature)
		return nil
	}
	policy, err := architecture.LoadPolicy(*root)
	if err != nil {
		return err
	}
	switch args[0] {
	case "check":
		if err := architecture.Check(policy, sources, time.Now()); err != nil {
			return err
		}
		contracts, err := architecture.LoadContracts(*root)
		if err != nil {
			return err
		}
		if err := architecture.CheckContracts(policy, sources, contracts); err != nil {
			return err
		}
		fmt.Printf("Architecture verified across %d modules, %d Go files and %d API contracts.\n", len(policy.Modules), len(sources), len(contracts))
	case "graph":
		fmt.Print(architecture.GraphReport(policy, sources))
	case "impact":
		merge, changes, err := architecture.GitChanges(*root, *base)
		if err != nil {
			return fmt.Errorf("cannot assess changes; use full checks: %w", err)
		}
		fmt.Println("Merge base:", merge)
		fmt.Print(architecture.AnalyzeImpact(policy, sources, changes).Report())
	default:
		return fmt.Errorf("unknown command %q", args[0])
	}
	return nil
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
