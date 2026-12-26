/* What the last trap on this thread was, for the process log. */
#include <stddef.h>

/* The runtime of a library has this function, and its own takes the place of this one. A program has none: it ends at a trap. */
__attribute__((weak)) const char *blood_last_trap_msg(void) { return NULL; }

/* Copies as much of it as there is room for and answers how much that is. */
size_t gateway_trap_text(unsigned char *into, size_t room) {
	const char *said = blood_last_trap_msg();
	size_t length = 0;
	while (said != NULL && length < room && said[length] != 0) {
		into[length] = (unsigned char)said[length];
		length++;
	}
	return length;
}
