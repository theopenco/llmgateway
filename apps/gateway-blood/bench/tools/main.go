// benchtool is the compiled half of the benchmark harness: the mock provider, the load generator and
// the client that holds long answers open. They are Go so that none is the bottleneck next to a
// single-process gateway.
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
		case "hold":
			runHold(os.Args[2:])
			return
		}
	}
	fmt.Fprintln(os.Stderr, "usage: benchtool upstream | load [flags] | hold [flags]")
	os.Exit(2)
}
