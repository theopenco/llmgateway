// A 64x64 solid red PNG. Deliberately not a 1x1 pixel: several OpenAI-compatible
// serving stacks reject a degenerate image before the model ever sees it, which
// fails the check on endpoints whose vision support is fine.
export const RED_IMAGE_DATA_URL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3IPanc8OLDQitxAAAAAElFTkSuQmCC";

/** The most images a test request carries, which bounds what one can cost. */
export const MAX_VERIFIED_CHAT_IMAGES = 100;

// The same PNG served from apps/ui/public, for probing whether an endpoint
// fetches remote image URLs itself.
export const RED_IMAGE_URL = "https://llmgateway.io/verification/red.png";
