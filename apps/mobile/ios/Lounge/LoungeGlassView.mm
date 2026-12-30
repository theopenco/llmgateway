#import "LoungeGlassView.h"

#import <react/renderer/components/LoungeNativeSpec/ComponentDescriptors.h>
#import <react/renderer/components/LoungeNativeSpec/Props.h>

using namespace facebook::react;

@implementation LoungeGlassView {
	UIVisualEffectView *_material;
	BOOL _interactive;
	BOOL _prepared;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
	return concreteComponentDescriptorProvider<LoungeGlassComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
	if (self = [super initWithFrame:frame]) {
		static const auto defaults = std::make_shared<const LoungeGlassProps>();
		_props = defaults;
		_material = [[UIVisualEffectView alloc] initWithEffect:nil];
		_material.layer.cornerCurve = kCACornerCurveContinuous;
		_material.clipsToBounds = YES;
		[self addSubview:_material];
	}
	return self;
}

- (void)layoutSubviews {
	[super layoutSubviews];
	_material.frame = self.bounds;
}

// Content belongs inside the material, or the material blurs it.
- (void)mountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView
						  index:(NSInteger)index {
	[_material.contentView insertSubview:childComponentView atIndex:index];
}

- (void)unmountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView
							index:(NSInteger)index {
	[childComponentView removeFromSuperview];
}

- (void)updateProps:(const Props::Shared &)props oldProps:(const Props::Shared &)oldProps {
	const auto &next = *std::static_pointer_cast<const LoungeGlassProps>(props);
	if (!_prepared || _interactive != next.interactive) {
		_prepared = YES;
		_interactive = next.interactive;
		if (@available(iOS 26.0, *)) {
			UIGlassEffect *glass = [UIGlassEffect effectWithStyle:UIGlassEffectStyleRegular];
			glass.interactive = _interactive;
			_material.effect = glass;
		} else {
			_material.effect =
				[UIBlurEffect effectWithStyle:UIBlurEffectStyleSystemThinMaterial];
		}
	}
	_material.layer.cornerRadius = next.radius;
	[super updateProps:props oldProps:oldProps];
}

@end

Class<RCTComponentViewProtocol> LoungeGlassCls(void) { return LoungeGlassView.class; }
