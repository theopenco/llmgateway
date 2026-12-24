// benchtool is the compiled half of the benchmark harness: the mock provider and the load
// generator. Both are Go so that neither one is the bottleneck next to a single-process gateway.
package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "upstream":
			runUpstream()
			return
		case "load":
			runLoad(os.Args[2:])
			return
		}
	}
	fmt.Fprintln(os.Stderr, "usage: benchtool upstream | load [flags]")
	os.Exit(2)
}
