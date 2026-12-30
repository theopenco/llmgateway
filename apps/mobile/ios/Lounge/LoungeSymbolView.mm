#import "LoungeSymbolView.h"

#import <React/RCTConversions.h>
#import <react/renderer/components/LoungeNativeSpec/ComponentDescriptors.h>
#import <react/renderer/components/LoungeNativeSpec/Props.h>

using namespace facebook::react;

@implementation LoungeSymbolView {
	UIImageView *_image;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
	return concreteComponentDescriptorProvider<LoungeSymbolComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
	if (self = [super initWithFrame:frame]) {
		static const auto defaults = std::make_shared<const LoungeSymbolProps>();
		_props = defaults;
		_image = [UIImageView new];
		_image.contentMode = UIViewContentModeCenter;
		self.contentView = _image;
	}
	return self;
}

static UIImageSymbolWeight LoungeSymbolWeightValue(LoungeSymbolWeight weight) {
	switch (weight) {
		case LoungeSymbolWeight::Light: return UIImageSymbolWeightLight;
		case LoungeSymbolWeight::Medium: return UIImageSymbolWeightMedium;
		case LoungeSymbolWeight::Semibold: return UIImageSymbolWeightSemibold;
		case LoungeSymbolWeight::Bold: return UIImageSymbolWeightBold;
		default: return UIImageSymbolWeightRegular;
	}
}

- (void)updateProps:(const Props::Shared &)props oldProps:(const Props::Shared &)oldProps {
	const auto &previous = *std::static_pointer_cast<const LoungeSymbolProps>(_props);
	const auto &next = *std::static_pointer_cast<const LoungeSymbolProps>(props);
	if (!_image.image || previous.name != next.name || previous.pointSize != next.pointSize ||
		previous.weight != next.weight) {
		UIImageSymbolConfiguration *configuration = [UIImageSymbolConfiguration
			configurationWithPointSize:next.pointSize
								weight:LoungeSymbolWeightValue(next.weight)];
		UIImage *image = [UIImage systemImageNamed:RCTNSStringFromString(next.name)
								 withConfiguration:configuration];
		if (!image && !next.fallback.empty()) {
			image = [UIImage systemImageNamed:RCTNSStringFromString(next.fallback)
							withConfiguration:configuration];
		}
		if (@available(iOS 17.0, *)) {
			if (_image.image && image && self.window && previous.name != next.name) {
				[_image setSymbolImage:image
					withContentTransition:[NSSymbolReplaceContentTransition replaceDownUpTransition]];
			} else {
				_image.image = image;
			}
		} else {
			_image.image = image;
		}
	}
	_image.tintColor = RCTUIColorFromSharedColor(next.tint);
	[super updateProps:props oldProps:oldProps];
}

- (void)prepareForRecycle {
	[super prepareForRecycle];
	_image.image = nil;
}

@end

Class<RCTComponentViewProtocol> LoungeSymbolCls(void) { return LoungeSymbolView.class; }
